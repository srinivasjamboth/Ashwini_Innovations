import type {
  Automation,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  InteractiveReplyTriggerConfig,
  TagTriggerConfig,
  SendMessageStepConfig,
  SendButtonsStepConfig,
  SendListStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  SendMediaStepConfig,
  SendFlowStepConfig,
  CaptureReplyStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  CreateDealStepConfig,
  AssignConversationStepConfig,
} from '@/types'
import { supabaseAdmin } from './admin-client'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { MAX_TAG_CHAIN_DEPTH, getTagChainDepth } from '@/lib/contacts/tag-chain'
import { engineSendText, engineSendTemplate, engineSendInteractive, engineSendMedia, engineSendFlow } from './meta-send'
import { firstScreenIdOf } from '@/lib/whatsapp/flow-json'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder'
import {
  evaluateMultiCondition,
  isBuiltinContactAttribute,
  isMultiConditionConfig,
  type ConditionBranch,
} from './condition'

/**
 * `automation_pending_executions.kind` marker for Ask-a-Question runs
 * parked on `capture_reply`. The row's `context.vars[WAIT_REPLY_MARKER]`
 * carries the variable name the inbound answer gets stored under; the
 * webhook's resume path deletes the marker before continuing. Cron only
 * drains `kind='timer'` rows, so these never fire on the clock.
 */
const WAIT_REPLY_MARKER = '_wait_reply'

/**
 * How long a parked Ask-a-Question run stays resumable. Deliberately
 * far past any practical reply window; an unanswered prompt simply
 * stays `pending` and is superseded the next time the trigger fires.
 */
const WAIT_REPLY_TTL_MS = 30 * 86_400_000

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  /** Raw message text, for keyword_match + message_content conditions. */
  message_text?: string
  /** Conversation the event belongs to, if any. */
  conversation_id?: string
  /** Arbitrary variables accumulated during execution. */
  vars?: Record<string, unknown>
  /** The tag id that was added, for tag_added trigger. */
  tag_id?: string
  /** Agent the conversation was assigned to, for conversation_assigned. */
  agent_id?: string
  /** Button / list-row id the customer tapped, for interactive_reply. */
  interactive_reply_id?: string
}

export interface DispatchInput {
  /** Account-level tenancy key. Drives the lookup of which active
   *  automations to fire — `automations.account_id` is the tenant
   *  isolation after migration 017. Replaces the previous `userId`
   *  field; the per-automation user_id is read off each row when
   *  needed (sender identity for outbound messages, log audit). */
  accountId: string
  triggerType: AutomationTriggerType
  contactId?: string | null
  context?: AutomationContext
}

/**
 * Fire all active automations matching the given trigger for an
 * account.
 *
 * Must never throw — callers use fire-and-forget from the webhook.
 * All errors are caught and logged; per-automation failures are
 * recorded into automation_logs with status='failed'.
 */
export async function runAutomationsForTrigger(input: DispatchInput): Promise<void> {
  try {
    const db = supabaseAdmin()

    // Tenant isolation. `contactId` can be caller-supplied (the manual
    // POST /api/automations/engine entrypoint reads it straight from the
    // request body), and every step below runs through the service-role
    // client, which bypasses RLS. So before any step can touch the
    // contact, verify it actually belongs to this account. A foreign or
    // forged id is refused silently — callers are fire-and-forget, and a
    // distinct error would leak whether a given contact UUID exists.
    if (input.contactId) {
      const { data: owned, error: ownErr } = await db
        .from('contacts')
        .select('id')
        .eq('id', input.contactId)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (ownErr) {
        console.error('[automations] contact ownership check failed:', ownErr)
        return
      }
      if (!owned) {
        console.warn('[automations] contact not in account, refusing dispatch', input.contactId)
        return
      }
    }

    // Same argument for `context.conversation_id` (GHSA-m4fx-g6pr-hrw8).
    // It rides in on the same caller-supplied body, and every send step
    // writes a `messages` row and a `conversations` preview update keyed
    // on it through the service-role client — so an unvalidated id let a
    // caller inject a message into another tenant's conversation. Refuse
    // the same way: silently, with no existence oracle.
    if (input.context?.conversation_id) {
      const { data: conv, error: convErr } = await db
        .from('conversations')
        .select('id')
        .eq('id', input.context.conversation_id)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (convErr) {
        console.error('[automations] conversation ownership check failed:', convErr)
        return
      }
      if (!conv) {
        console.warn(
          '[automations] conversation not in account, refusing dispatch',
          input.context.conversation_id,
        )
        return
      }
    }

    const { data: automations, error } = await db
      .from('automations')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('trigger_type', input.triggerType)
      .eq('is_active', true)

    if (error) {
      console.error('[automations] fetch failed:', error)
      return
    }
    if (!automations || automations.length === 0) return

    for (const automation of automations as Automation[]) {
      if (!triggerMatches(automation, input.context)) continue
      try {
        await executeAutomation(automation, input)
      } catch (err) {
        console.error('[automations] execute failed:', automation.id, err)
      }
    }
  } catch (err) {
    console.error('[automations] dispatch failed:', err)
  }
}

/**
 * Resume a run that was parked at a wait step. Called from the cron
 * endpoint after it grabs a due `automation_pending_executions` row.
 */
export async function resumePendingExecution(pending: {
  id: string
  automation_id: string
  /** Audit-only; the automation row carries account_id for tenancy. */
  user_id: string
  /** Account-scoped lookups read from the automation row, so this
   *  field is just here to mirror the row shape and keep the cron's
   *  pass-through self-documenting. */
  account_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  context: AutomationContext
}): Promise<void> {
  const db = supabaseAdmin()
  const { data: automation, error } = await db
    .from('automations')
    .select('*')
    .eq('id', pending.automation_id)
    .single()

  if (error || !automation) {
    console.error('[automations] resume: missing automation', pending.automation_id, error)
    await markPending(pending.id, 'failed')
    return
  }

  try {
    await executeStepsFrom({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: pending.context ?? {},
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    })
    await markPending(pending.id, 'done')
  } catch (err) {
    console.error('[automations] resume failed:', err)
    await markPending(pending.id, 'failed')
  }
}

// ------------------------------------------------------------
// Internal execution
// ------------------------------------------------------------

/**
 * Claim a pending row with a conditional update — the same two-step
 * lock the cron endpoint uses, so an overlapping invocation (or the
 * webhook racing a due timer) never double-resumes a run.
 */
async function claimPending(id: string): Promise<boolean> {
  const { data: claimed } = await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status: 'running' })
    .eq('id', id)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle()
  return Boolean(claimed)
}

/**
 * Feed an inbound text reply into any Ask-a-Question runs parked on
 * this contact: store the answer under the captured variable, then
 * resume each run. Called from the inbound webhook after the
 * automation triggers fire.
 *
 * Must never throw — the webhook awaits it inside `after()`.
 * Button/list taps are excluded by the caller (a tap is not a typed
 * answer); interactive-form completions arrive on a different webhook.
 */
export async function resumeWaitRepliesForContact(input: {
  accountId: string
  contactId: string
  messageText: string
}): Promise<void> {
  try {
    const db = supabaseAdmin()
    // kind + status filters keep timer rows and already-running rows
    // out; account scoping guards the service-role read. A contact
    // with several parked runs gets all of them resumed — each run
    // captures into its own context.
    const { data: rows, error } = await db
      .from('automation_pending_executions')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('contact_id', input.contactId)
      .eq('kind', 'wait_reply')
      .eq('status', 'pending')
      .order('run_at', { ascending: true })
      .limit(10)
    if (error) {
      console.error('[automations] wait_reply fetch failed:', error)
      return
    }

    for (const row of rows ?? []) {
      if (!(await claimPending(row.id as string))) continue

      const context = ((row.context as AutomationContext | null) ?? {}) as AutomationContext
      const vars = { ...(context.vars ?? {}) }
      const marker = vars[WAIT_REPLY_MARKER]
      delete vars[WAIT_REPLY_MARKER]
      // The question node's variable name; `reply` is the fallback for
      // rows compiled before variables were required.
      const variable = typeof marker === 'string' && marker.trim() ? marker.trim() : 'reply'
      context.vars = { ...vars, [variable]: input.messageText }

      try {
        await resumePendingExecution({
          id: row.id as string,
          automation_id: row.automation_id as string,
          account_id: row.account_id as string,
          user_id: row.user_id as string,
          contact_id: (row.contact_id as string | null) ?? null,
          log_id: (row.log_id as string | null) ?? null,
          parent_step_id: (row.parent_step_id as string | null) ?? null,
          branch: (row.branch as 'yes' | 'no' | null) ?? null,
          next_step_position: row.next_step_position as number,
          context,
        })
      } catch (err) {
        console.error('[automations] wait_reply resume failed:', err)
        await markPending(row.id as string, 'failed')
      }
    }
  } catch (err) {
    console.error('[automations] wait_reply dispatch failed:', err)
  }
}

async function executeAutomation(automation: Automation, input: DispatchInput) {
  const db = supabaseAdmin()

  const { data: log, error: logErr } = await db
    .from('automation_logs')
    .insert({
      automation_id: automation.id,
      // Tenancy: matches automation.account_id (NOT NULL post-017).
      account_id: automation.account_id,
      // Audit: keeps the historical "author of this automation"
      // pointer so logs still attribute to the right user even
      // after teammates join the account.
      user_id: automation.user_id,
      contact_id: input.contactId ?? null,
      trigger_event: input.triggerType,
      steps_executed: [],
      // Seeded pessimistically. The row is written BEFORE any step runs,
      // and every terminal path below overwrites it (`appendResults` at
      // the outermost scope, or `finalizeLog`). Seeding 'success' meant a
      // run that died mid-flight — the process frozen, the pod recycled —
      // left a permanent `status: 'success'` with `steps_executed: []`,
      // indistinguishable from an automation that genuinely had nothing
      // to do. 'failed' inverts that: the status only becomes success if
      // execution actually reached the end. See issue #409.
      status: 'failed',
    })
    .select()
    .single()

  if (logErr || !log) {
    console.error('[automations] cannot create log:', logErr)
    return
  }

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: input.context ?? {},
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
  })

  // Atomic counter update via the SQL function from migration 007.
  // Doing this with a client-side read-modify-write raced when the
  // same automation fired for two contacts simultaneously — both
  // would read N and both write N+1, losing one count permanently.
  const { error: rpcErr } = await db.rpc('increment_automation_execution_count', {
    p_automation_id: automation.id,
  })
  if (rpcErr) {
    console.error('[automations] increment counter failed:', rpcErr)
  }
}

interface ExecuteArgs {
  automation: Automation
  contactId: string | null
  context: AutomationContext
  parentStepId: string | null
  branch: ConditionBranch | null
  startPosition: number
  logId: string | null
  triggerEvent: string
}

async function executeStepsFrom(args: ExecuteArgs): Promise<void> {
  const db = supabaseAdmin()

  const baseQuery = db
    .from('automation_steps')
    .select('*')
    .eq('automation_id', args.automation.id)
    .gte('position', args.startPosition)
    .order('position', { ascending: true })

  const scoped =
    args.parentStepId === null
      ? baseQuery.is('parent_step_id', null)
      : baseQuery.eq('parent_step_id', args.parentStepId).eq('branch', args.branch ?? 'yes')

  const { data: steps, error: stepsErr } = await scoped

  if (stepsErr) {
    await finalizeLog(args.logId, 'failed', stepsErr.message)
    return
  }
  if (!steps || steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await finalizeLog(args.logId, 'success', null)
    }
    return
  }

  const results: AutomationLogStepResult[] = []
  let status: 'success' | 'partial' | 'failed' = 'success'
  let errorMessage: string | null = null

  for (const step of steps as AutomationStep[]) {
    // `wait` is the suspension point: enqueue and stop processing this
    // scope. The cron endpoint will pick it up later.
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig
      const ms = waitMs(cfg)
      await db.from('automation_pending_executions').insert({
        automation_id: args.automation.id,
        // Tenancy: account_id required NOT NULL post-017.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        contact_id: args.contactId,
        log_id: args.logId,
        parent_step_id: args.parentStepId,
        branch: args.branch,
        next_step_position: step.position + 1,
        context: args.context,
        run_at: new Date(Date.now() + ms).toISOString(),
        status: 'pending',
        // Explicit post-055: cron only drains timer rows.
        kind: 'timer',
      })
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail: `waiting ${cfg.amount} ${cfg.unit}`,
      })
      status = 'partial'
      await appendResults(args.logId, results, status, errorMessage)
      return
    }

    try {
      if (step.step_type === 'condition') {
        const cfg = step.step_config as ConditionStepConfig
        const { branch, reason } = await evaluateCondition(cfg, args)
        results.push({
          step_id: step.id,
          step_type: 'condition',
          status: 'success',
          detail: `branch=${branch} (${reason})`,
        })
        // Recurse into the chosen branch at position 0 (children use their
        // own ordering within the branch scope).
        await executeStepsFrom({
          ...args,
          parentStepId: step.id,
          branch,
          startPosition: 0,
          logId: args.logId,
        })
        continue
      }

      // `capture_reply` (Ask a Question) is the second suspension
      // point: send the question, park the run on a `wait_reply`
      // pending row, and stop processing this scope. The inbound
      // webhook resumes it via `resumeWaitRepliesForContact` — cron
      // never drains these rows (it filters kind='timer').
      if (step.step_type === 'capture_reply') {
        const cfg = step.step_config as CaptureReplyStepConfig
        if (!args.contactId) throw new Error('capture_reply needs a contact')
        const text = interpolate(cfg.text ?? '', args)
        if (!text.trim()) throw new Error('capture_reply has empty question text')
        const conversationId = await resolveConversationId(args)
        const { whatsapp_message_id } = await engineSendText({
          accountId: args.automation.account_id,
          userId: args.automation.user_id,
          conversationId,
          contactId: args.contactId,
          text,
        })
        await db.from('automation_pending_executions').insert({
          automation_id: args.automation.id,
          account_id: args.automation.account_id,
          user_id: args.automation.user_id,
          contact_id: args.contactId,
          log_id: args.logId,
          parent_step_id: args.parentStepId,
          branch: args.branch,
          next_step_position: step.position + 1,
          context: {
            ...args.context,
            vars: {
              ...(args.context.vars ?? {}),
              [WAIT_REPLY_MARKER]: cfg.variable || 'reply',
            },
          },
          // run_at only orders rows within the kind='wait_reply' set;
          // no clock ever fires it.
          run_at: new Date(Date.now() + WAIT_REPLY_TTL_MS).toISOString(),
          status: 'pending',
          kind: 'wait_reply',
        })
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'success',
          detail: `question sent (${whatsapp_message_id}); awaiting reply`,
        })
        status = 'partial'
        await appendResults(args.logId, results, status, errorMessage)
        return
      }

      const detail = await runStep(step, args)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: msg,
      })
      status = 'failed'
      errorMessage = msg
      break
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, results, status, errorMessage)
  } else {
    // Nested branch — just append results; parent scope decides final status.
    await appendResults(args.logId, results, null, errorMessage)
  }
}

async function runStep(step: AutomationStep, args: ExecuteArgs): Promise<string> {
  const db = supabaseAdmin()

  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig
      if (!args.contactId) throw new Error('send_message needs a contact')
      const text = interpolate(cfg.text, args)
      if (!text.trim()) throw new Error('send_message has empty text')
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        text,
      })
      return `sent via Meta (${whatsapp_message_id})`
    }

    case 'send_buttons':
    case 'send_list': {
      const payload = step.step_config as SendButtonsStepConfig | SendListStepConfig
      if (!args.contactId) throw new Error(`${step.step_type} needs a contact`)
      // Validate against Meta's limits before the network call so a bad
      // payload surfaces as a clear failed-step detail rather than a raw
      // Meta 400 mid-conversation.
      const check = validateInteractivePayload(payload)
      if (!check.ok) throw new Error(check.error)
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendInteractive({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        payload,
      })
      return `interactive sent via Meta (${whatsapp_message_id})`
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig
      if (!args.contactId) throw new Error('send_template needs a contact')
      if (!cfg.template_name) throw new Error('send_template needs template_name')
      const conversationId = await resolveConversationId(args)

      // Per-contact values: every param may embed `{{ vars.x }}` /
      // `{{ message.text }}`, resolved exactly like send_message text.
      const fill = (v: string) => interpolate(v, args)

      // When structured varMappings are present (fixed text, contact field,
      // contact attribute, or Ask-a-Question reply + fallback), load the
      // contact/custom values lazily once so sends resolve per recipient.
      let body: string[] | undefined
      let headerText: string | undefined = cfg.headerText ? fill(cfg.headerText) : undefined
      let buttonParams: Record<number, string> | undefined = cfg.buttonParams
        ? Object.fromEntries(
            Object.entries(cfg.buttonParams).map(([k, v]) => [Number(k), fill(String(v))]),
          )
        : undefined
      const missingKeys: string[] = []

      if (cfg.varMappings && Object.keys(cfg.varMappings).length > 0) {
        const mappings = cfg.varMappings
        const needsContact = Object.values(mappings).some((m) => m.type === 'field')
        const customFieldIds = Array.from(
          new Set(
            Object.values(mappings)
              .filter((m) => m.type === 'custom_field' && m.value)
              .map((m) => m.value),
          ),
        )
        let contactRow: Record<string, unknown> | null = null
        if (needsContact) {
          const { data } = await db
            .from('contacts')
            .select('name, phone, email, company')
            .eq('id', args.contactId)
            .eq('account_id', args.automation.account_id)
            .maybeSingle()
          contactRow = (data as Record<string, unknown> | null) ?? null
        }
        const customMap = new Map<string, string>()
        if (customFieldIds.length > 0) {
          const { data: vals } = await db
            .from('contact_custom_values')
            .select('custom_field_id, value')
            .eq('contact_id', args.contactId)
            .in('custom_field_id', customFieldIds)
          for (const row of (vals ?? []) as Array<{ custom_field_id: string; value?: string | null }>) {
            if (row.value != null) customMap.set(row.custom_field_id, String(row.value))
          }
        }

        const resolveMapped = (
          m: { type: 'static' | 'field' | 'custom_field' | 'variable'; value: string; fallback?: string },
          label: string,
        ): string => {
          let resolved = ''
          if (m.type === 'static') {
            resolved = fill(m.value ?? '')
          } else if (m.type === 'field') {
            const raw = contactRow?.[m.value]
            resolved = raw == null ? '' : String(raw)
          } else if (m.type === 'custom_field') {
            resolved = customMap.get(m.value) ?? ''
          } else if (m.type === 'variable') {
            const raw = args.context.vars?.[m.value]
            resolved = raw == null ? '' : String(raw)
          }
          const finalValue = resolved.trim() ? resolved : (m.fallback ? fill(m.fallback) : '')
          if (!finalValue.trim()) missingKeys.push(label)
          return finalValue
        }

        const bodyKeys = Object.keys(mappings)
          .filter((k) => /^\d+$/.test(k))
          .sort((a, b) => Number(a) - Number(b))
        if (bodyKeys.length > 0) {
          body = bodyKeys.map((k) => resolveMapped(mappings[k], `body {{${k}}}`))
        }
        if (mappings.header) {
          headerText = resolveMapped(mappings.header, 'header {{1}}')
        }
        const btnKeys = Object.keys(mappings).filter((k) => /^button\.\d+$/.test(k))
        if (btnKeys.length > 0) {
          buttonParams = { ...(buttonParams ?? {}) }
          for (const k of btnKeys) {
            const idx = Number(k.split('.')[1])
            buttonParams[idx] = resolveMapped(mappings[k], `button ${idx + 1} {{1}}`)
          }
        }
      } else if (Array.isArray(cfg.body)) {
        body = cfg.body.map(fill)
        body.forEach((v, i) => {
          if (!v.trim()) missingKeys.push(`body {{${i + 1}}}`)
        })
      } else if (cfg.variables) {
        body = Object.keys(cfg.variables)
          .sort((a, b) => {
            const na = Number(a)
            const nb = Number(b)
            const aNum = Number.isFinite(na)
            const bNum = Number.isFinite(nb)
            if (aNum && bNum) return na - nb
            if (aNum) return -1
            if (bNum) return 1
            return a.localeCompare(b)
          })
          .map((k) => fill(String(cfg.variables![k])))
      }

      // Broadcast safety rule: never send a template with missing required parameters.
      if (missingKeys.length > 0) {
        const reason = `skipped template "${cfg.template_name}": missing required parameter(s) (${missingKeys.join(', ')})`
        console.warn(`[automations] ${reason}`)
        return reason
      }

      const messageParams: SendTimeParams = {
        body,
        headerText: headerText || undefined,
        headerMediaUrl: cfg.headerMediaUrl?.trim() || undefined,
        buttonParams,
      }

      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        templateName: cfg.template_name,
        language: cfg.language,
        params: body,
        messageParams,
      })
      return `template sent via Meta (${whatsapp_message_id})`
    }

    case 'send_media': {
      const cfg = step.step_config as SendMediaStepConfig
      if (!args.contactId) throw new Error('send_media needs a contact')
      if (!cfg.link) throw new Error('send_media needs a media link')
      const kind = cfg.kind === 'audio' || cfg.kind === 'video' || cfg.kind === 'document' ? cfg.kind : 'image'
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendMedia({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        kind,
        link: cfg.link,
        // Interpolated like send_message text; Meta drops caption on
        // audio itself (sendMediaMessage strips it before the call).
        caption: cfg.caption ? interpolate(cfg.caption, args) : undefined,
        filename: cfg.filename,
      })
      return `${kind} sent via Meta (${whatsapp_message_id})`
    }

    case 'send_flow': {
      const cfg = step.step_config as SendFlowStepConfig
      if (!args.contactId) throw new Error('send_flow needs a contact')
      if (!cfg.flow_id) throw new Error('send_flow needs flow_id')
      // Resolve the form through the account AND currently connected WABA
      // so a forged/stale id can't send another WABA's Flow. Only published,
      // non-removed rows with a Meta id are sendable.
      const { data: waCfg } = await db
        .from('whatsapp_config')
        .select('waba_id')
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      const wabaId = (waCfg as { waba_id?: string | null } | null)?.waba_id ?? null
      if (!wabaId) throw new Error('send_flow: WhatsApp Business account not connected')

      const { data: form, error: formErr } = await db
        .from('whatsapp_flows')
        .select('id, name, meta_flow_id, flow_json')
        .eq('id', cfg.flow_id)
        .eq('account_id', args.automation.account_id)
        .eq('waba_id', wabaId)
        .is('removed_at', null)
        .eq('status', 'published')
        .maybeSingle()
      if (formErr) throw new Error(`flow lookup failed: ${formErr.message}`)
      if (!form?.meta_flow_id) throw new Error('send_flow: published form not found for connected WABA')
      const firstScreen = firstScreenIdOf(
        (form.flow_json as { screens?: unknown } | null)?.screens,
      )
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendFlow({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        name: form.meta_flow_id as string,
        firstScreenId: firstScreen ?? undefined,
        bodyText: `📋 ${form.name ?? 'Form'}`,
      })
      return `form sent via Meta (${whatsapp_message_id})`
    }

    case 'add_tag': {
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('add_tag needs contact + tag_id')
      const added = await addContactTagIfAbsent(db, {
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagId: cfg.tag_id,
      })
      if (!added) return `tag ${cfg.tag_id} already present`

      const depth = getTagChainDepth(args.context)
      if (depth >= MAX_TAG_CHAIN_DEPTH) {
        console.warn('[automations] tag_added chain depth limit reached', {
          automationId: args.automation.id,
          contactId: args.contactId,
          tagId: cfg.tag_id,
          depth,
        })
        return `tag ${cfg.tag_id} added; tag_added dispatch skipped at depth ${depth}`
      }

      await runAutomationsForTrigger({
        accountId: args.automation.account_id,
        triggerType: 'tag_added',
        contactId: args.contactId,
        context: {
          ...args.context,
          tag_id: cfg.tag_id,
          vars: {
            ...(args.context.vars ?? {}),
            _tag_chain_depth: depth + 1,
          },
        },
      })
      return `tag ${cfg.tag_id} added and tag_added dispatched`
    }

    case 'remove_tag': {
      // See add_tag: tenant scoping relies on the runAutomationsForTrigger
      // ownership guard, since contact_tags carries no account_id.
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('remove_tag needs contact + tag_id')
      await db
        .from('contact_tags')
        .delete()
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.tag_id)
      return `tag ${cfg.tag_id} removed`
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig
      if (!args.contactId) throw new Error('assign_conversation needs a contact')
      let agentId = cfg.agent_id
      if (cfg.mode === 'round_robin') {
        // Pick any member of the account. The existing implementation
        // only ever returned the automation's author; preserving that
        // shape until a real round-robin algorithm replaces it.
        const { data: profiles } = await db
          .from('profiles')
          .select('user_id')
          .eq('account_id', args.automation.account_id)
          .limit(1)
        agentId = profiles?.[0]?.user_id
      }
      if (!agentId) return 'no agent resolved'
      await db
        .from('conversations')
        .update({ assigned_agent_id: agentId })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return `assigned to ${agentId}`
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig
      if (!args.contactId) throw new Error('update_contact_field needs a contact')
      // Resolve workflow variables ({{ vars.* }}, {{ message.text }}) so custom
      // values can be populated dynamically from the triggering context.
      const value = interpolate(cfg.value, args)

      // Custom fields are encoded as `custom:<custom_field_id>`; anything else
      // is a built-in contact column.
      if (cfg.field.startsWith('custom:')) {
        const customFieldId = cfg.field.slice('custom:'.length)
        if (!customFieldId) {
          return `field ${cfg.field} not writable from automations`
        }
        // Defense in depth: the service-role client bypasses RLS, so confirm
        // the field definition belongs to this account before writing.
        const { data: field } = await db
          .from('custom_fields')
          .select('id')
          .eq('id', customFieldId)
          .eq('account_id', args.automation.account_id)
          .maybeSingle()
        if (!field) {
          return `field ${cfg.field} not writable from automations`
        }
        // Upsert on the table's UNIQUE(contact_id, custom_field_id) so repeated
        // runs overwrite rather than duplicate. Tenancy is enforced above and,
        // for the contact side, by the entry-point ownership guard.
        await db
          .from('contact_custom_values')
          .upsert(
            { contact_id: args.contactId, custom_field_id: customFieldId, value },
            { onConflict: 'contact_id,custom_field_id' },
          )
        return `custom field updated`
      }

      const allowed = new Set(['name', 'email', 'company'])
      if (!allowed.has(cfg.field)) {
        return `field ${cfg.field} not writable from automations`
      }
      // Defense in depth: scope the service-role write to the account so
      // a future caller that skips the entry-point ownership guard still
      // cannot write across tenants.
      await db
        .from('contacts')
        .update({ [cfg.field]: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
      return `${cfg.field} updated`
    }

    case 'create_deal': {
      const cfg = step.step_config as CreateDealStepConfig
      if (!cfg.pipeline_id || !cfg.stage_id) throw new Error('create_deal needs pipeline + stage')
      // Match the account's configured default currency rather than
      // the static `deals.currency` DB default — keeps automation-
      // created deals consistent with the one-currency-per-account
      // rule (issue #218). Fall back to USD if the row is somehow
      // missing the value (pre-021 forks).
      const { data: acct } = await db
        .from('accounts')
        .select('default_currency')
        .eq('id', args.automation.account_id)
        .maybeSingle()
      await db.from('deals').insert({
        // Tenancy + audit, same split as automation_logs above.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        pipeline_id: cfg.pipeline_id,
        stage_id: cfg.stage_id,
        contact_id: args.contactId,
        title: interpolate(cfg.title, args),
        value: cfg.value ?? 0,
        currency: acct?.default_currency ?? 'USD',
        status: 'open',
      })
      return 'deal created'
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig
      if (!cfg.url) throw new Error('send_webhook needs url')
      // SSRF guard: the URL and headers are account-controlled and the
      // server makes the request, so refuse any destination that resolves
      // to a private / loopback / link-local / reserved address. Mirrors
      // the webhook_endpoints delivery path (see lib/webhooks/deliver.ts).
      if (!(await isDeliverableUrl(cfg.url))) {
        throw new Error('send_webhook: destination not allowed')
      }
      // Method comes from the node config; legacy steps stored before
      // the method field existed keep their POST-only behaviour.
      const method = (cfg.method ?? 'POST').toUpperCase()
      const init: RequestInit = {
        method,
        headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
        // Do NOT follow redirects — a public URL could 3xx-bounce to an
        // internal address, defeating the guard above. Bound the request
        // so a hung/slow internal host can't tie up the runner.
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      }
      if (method !== 'GET' && method !== 'HEAD') {
        init.body = cfg.body_template
          ? interpolate(cfg.body_template, args)
          : JSON.stringify(args.context)
      }
      const res = await fetch(cfg.url, init)
      if (!res.ok) throw new Error(`webhook returned ${res.status}`)
      return `webhook ${res.status}`
    }

    case 'close_conversation': {
      if (!args.contactId) throw new Error('close_conversation needs a contact')
      await db
        .from('conversations')
        .update({ status: 'closed', updated_at: new Date().toISOString() })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return 'conversation closed'
    }

    // Palette nodes without a live integration yet. Authoring +
    // validation + persistence are complete; the chain simply continues
    // past them, with the log carrying why. Replace these arms with real
    // sends once the integrations land.
    case 'google_sheet': {
      const msg = 'skipped removed node type "google_sheet" — continuing to next step'
      console.warn(`[automations] ${msg}`)
      return msg
    }

    case 'meta_capi': {
      const msg = 'skipped removed node type "meta_capi" — continuing to next step'
      console.warn(`[automations] ${msg}`)
      return msg
    }

    case 'noop': {
      const removed = (step.step_config as { skipped_removed?: unknown } | null)?.skipped_removed
      if (removed) {
        const msg = `skipped removed node type "${String(removed)}" — continuing to next step`
        console.warn(`[automations] ${msg}`)
        return msg
      }
      return 'no-op'
    }

    default:
      return `unknown step: ${step.step_type}`
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/**
 * Pick the conversation a send-type step should use. Prefer the id the
 * webhook handed us (it's the one that just got the inbound message);
 * fall back to the contact's conversation for resumed/wait paths and
 * manual engine POSTs. Throws if none exists — send steps have
 * no meaningful target without a conversation.
 */
async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const fromCtx = args.context.conversation_id
  if (fromCtx) {
    // Re-verify rather than trust the context. Dispatch already checks
    // a caller-supplied id, but a resumed run replays a context that
    // was persisted rows ago, and this is the last point before a
    // service-role write keyed on it (GHSA-m4fx-g6pr-hrw8).
    const { data, error } = await supabaseAdmin()
      .from('conversations')
      .select('id')
      .eq('id', fromCtx)
      .eq('account_id', args.automation.account_id)
      .maybeSingle()
    if (error) throw new Error(`conversation lookup failed: ${error.message}`)
    if (!data?.id) throw new Error('conversation does not belong to this account')
    return data.id as string
  }
  if (!args.contactId) throw new Error('cannot resolve conversation: no contact')
  const { data, error } = await supabaseAdmin()
    .from('conversations')
    .select('id')
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .maybeSingle()
  if (error) throw new Error(`conversation lookup failed: ${error.message}`)
  if (!data?.id) {
    const prefix = args.triggerEvent === 'tag_added'
      ? 'tag_added automation cannot send'
      : 'cannot send'
    throw new Error(`${prefix}: contact has no existing conversation`)
  }
  return data.id as string
}

/** Letter, digit or underscore in any script — the "inside a word" test. */
const WORD_CHAR = '[\\p{L}\\p{N}_]'

/**
 * Whole-word keyword test, behind `match_type: 'word'` (issue #409 — a
 * one-letter keyword under `contains` fires on every message containing
 * that letter, e.g. "k" on "thanks").
 *
 * Deliberately NOT `\b`, which is defined against `[A-Za-z0-9_]` and so
 * breaks two cases that matter for WhatsApp traffic:
 *
 *   - A keyword carrying punctuation: `/\bhi!\b/` demands a word character
 *     after the "!", so it never matches "say hi!".
 *   - Any non-Latin script: every character of "안녕" is a non-word
 *     character to `\b`, so `/\b안녕\b/` matches nothing at all.
 *
 * Unicode-aware lookarounds handle both. Note this really is word-based:
 * it won't find "안녕" inside "안녕하세요", because a language that doesn't
 * delimit words with spaces has no word edge there. That's what `contains`
 * is for, and it stays the default.
 *
 * Exported for direct unit testing of the escaping / boundary edges.
 */
export function matchesWholeWord(
  text: string,
  keyword: string,
  caseSensitive = false,
): boolean {
  if (!keyword) return false
  // The keyword is account-supplied free text, so metacharacters have to
  // be literal — otherwise "(" is an unterminated group and RegExp throws.
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`,
    caseSensitive ? 'u' : 'iu',
  )
  return pattern.test(text)
}

export function triggerMatches(automation: Automation, ctx: AutomationContext | undefined): boolean {
  if (automation.trigger_type === 'keyword_match') {
    const cfg = automation.trigger_config as KeywordMatchTriggerConfig
    if (!cfg?.keywords || cfg.keywords.length === 0) return false
    const text = (ctx?.message_text ?? '').toString()
    if (!text) return false
    if (cfg.match_type === 'word') {
      return cfg.keywords.some((raw) =>
        matchesWholeWord(text, raw, cfg.case_sensitive),
      )
    }
    const haystack = cfg.case_sensitive ? text : text.toLowerCase()
    return cfg.keywords.some((raw) => {
      const k = cfg.case_sensitive ? raw : raw.toLowerCase()
      return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k)
    })
  }

  // Match on the tapped button / list-row id (exact). Lets multi-step
  // menus be chained: automation A sends buttons, automation B fires on
  // the reply id and sends the next step.
  if (automation.trigger_type === 'interactive_reply') {
    const cfg = automation.trigger_config as InteractiveReplyTriggerConfig
    const replyId = ctx?.interactive_reply_id
    if (!replyId || !Array.isArray(cfg?.reply_ids) || cfg.reply_ids.length === 0) {
      return false
    }
    return cfg.reply_ids.includes(replyId)
  }

  if (automation.trigger_type === 'tag_added') {
    const cfg = automation.trigger_config as TagTriggerConfig
    const tagId = ctx?.tag_id
    return Boolean(tagId && cfg?.tag_id && cfg.tag_id === tagId)
  }

  return true
}

async function evaluateCondition(
  cfg: ConditionStepConfig,
  args: ExecuteArgs,
): Promise<{ branch: ConditionBranch; reason: string }> {
  const db = supabaseAdmin()

  if (isMultiConditionConfig(cfg)) {
    if (!args.contactId) {
      return { branch: 'next', reason: 'no contact in context → Next Step' }
    }
    const attrIds = Array.from(
      new Set(cfg.conditions.map((r) => (r.attribute_id ?? '').trim()).filter(Boolean)),
    )
    const builtinIds = attrIds.filter(isBuiltinContactAttribute)
    const customIds = attrIds
      .filter((id) => !isBuiltinContactAttribute(id))
      .map((id) => (id.startsWith('custom:') ? id.slice('custom:'.length) : id))

    const valueMap = new Map<string, string | number | null>()

    if (builtinIds.length > 0) {
      const { data: contactRow } = await db
        .from('contacts')
        .select(builtinIds.join(','))
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      const rec = (contactRow ?? null) as Record<string, string | number | null> | null
      if (rec) {
        for (const col of builtinIds) {
          if (rec[col] !== undefined && rec[col] !== null) {
            valueMap.set(col, rec[col])
          }
        }
      }
    }

    if (customIds.length > 0) {
      const { data: customRows } = await db
        .from('contact_custom_values')
        .select('custom_field_id, value')
        .eq('contact_id', args.contactId)
        .in('custom_field_id', customIds)
      for (const row of (customRows ?? []) as Array<{ custom_field_id: string; value: string | number | null }>) {
        if (row.value !== undefined && row.value !== null) {
          valueMap.set(row.custom_field_id, row.value)
          valueMap.set(`custom:${row.custom_field_id}`, row.value)
        }
      }
    }

    return evaluateMultiCondition(cfg, (attrId) => valueMap.get(attrId))
  }

  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return { branch: 'no', reason: 'missing contact or tag' }
      const { count } = await db
        .from('contact_tags')
        .select('id', { count: 'exact', head: true })
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.operand)
      const ok = (count ?? 0) > 0
      return { branch: ok ? 'yes' : 'no', reason: ok ? 'has tag' : 'does not have tag' }
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand) return { branch: 'no', reason: 'missing contact or field' }
      const { data } = await db
        .from('contacts')
        .select(cfg.operand)
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      const v = (data as Record<string, unknown> | null)?.[cfg.operand]
      if (v === undefined || v === null) {
        return { branch: 'next', reason: `field "${cfg.operand}" unset → Next Step` }
      }
      const ok = String(v) === String(cfg.value ?? '')
      return { branch: ok ? 'yes' : 'no', reason: `${cfg.operand}=${String(v)}` }
    }
    case 'message_content': {
      const text = (args.context.message_text ?? '').toString()
      const ok = text.toLowerCase().includes((cfg.value ?? '').toLowerCase())
      return { branch: ok ? 'yes' : 'no', reason: ok ? 'message matched' : 'message did not match' }
    }
    case 'time_of_day': {
      const [from, to] = (cfg.operand ?? '').split('-')
      if (!from || !to) return { branch: 'no', reason: 'invalid time window' }
      const now = new Date()
      const mins = now.getHours() * 60 + now.getMinutes()
      const parse = (s: string) => {
        const [h, m] = s.split(':').map(Number)
        return (h || 0) * 60 + (m || 0)
      }
      const f = parse(from)
      const t = parse(to)
      const ok = f <= t ? mins >= f && mins < t : mins >= f || mins < t
      return { branch: ok ? 'yes' : 'no', reason: ok ? 'within window' : 'outside window' }
    }
    default:
      return { branch: 'no', reason: 'unknown condition subject' }
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs = cfg.unit === 'days' ? 86_400_000 : cfg.unit === 'hours' ? 3_600_000 : 60_000
  return Math.max(1_000, cfg.amount * unitMs)
}

function interpolate(s: string, args: ExecuteArgs): string {
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const [ns, prop] = String(key).split('.')
    if (ns === 'message' && prop === 'text') return String(args.context.message_text ?? '')
    if (ns === 'vars' && prop) return String(args.context.vars?.[prop] ?? '')
    return ''
  })
}

async function appendResults(
  logId: string | null,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null,
) {
  if (!logId) return
  const db = supabaseAdmin()
  const { data: existing } = await db
    .from('automation_logs')
    .select('steps_executed, status')
    .eq('id', logId)
    .single()
  const merged = [
    ...((existing?.steps_executed as AutomationLogStepResult[] | undefined) ?? []),
    ...newItems,
  ]
  const update: Record<string, unknown> = { steps_executed: merged }
  // Only overwrite status on the outermost scope — nested branches pass null.
  if (status !== null) {
    update.status = status
  }
  if (errorMessage) update.error_message = errorMessage
  await db.from('automation_logs').update(update).eq('id', logId)
}

async function finalizeLog(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null,
) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ status, error_message: errorMessage })
    .eq('id', logId)
}

async function markPending(id: string, status: 'done' | 'failed') {
  await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status })
    .eq('id', id)
}
