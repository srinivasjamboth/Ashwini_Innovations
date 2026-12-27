import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkLimit } from '@/lib/plans/entitlements'
import { decrypt } from '@/lib/whatsapp/encryption'
import { submitMessageTemplate } from '@/lib/whatsapp/meta-api'
import {
  validateTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators'
import { validateCarouselSubmission } from '@/lib/whatsapp/carousel'
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components'
import { ensureMediaHeaderHandle } from '@/lib/whatsapp/template-header-handle'
import { ensureCarouselCardHandles } from '@/lib/whatsapp/carousel-card-handle'
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize'

/**
 * Shared upsert payload builder — both the Meta-failure path and the
 * Meta-success path write nearly identical rows; dropping the shared
 * fields here means adding a column later only touches one spot.
 */
function buildUpsertRow(
  accountId: string,
  userId: string,
  wabaId: string,
  payload: TemplatePayload,
  extras: {
    status: 'DRAFT' | string
    metaTemplateId: string | null
    submissionError: string | null
  },
) {
  return {
    // Account tenancy — required NOT NULL on message_templates as
    // of migration 017. Without this an INSERT throws on the
    // not-null constraint.
    account_id: accountId,
    // Original author — kept as audit only.
    user_id: userId,
    waba_id: wabaId,
    removed_at: null,
    name: payload.name,
    category: payload.category,
    language: payload.language,
    header_type: payload.header_type ?? null,
    header_content: payload.header_content ?? null,
    header_media_url: payload.header_media_url ?? null,
    header_handle: payload.header_handle ?? null,
    body_text: payload.body_text,
    footer_text: payload.footer_text ?? null,
    buttons: payload.buttons ?? null,
    sample_values: payload.sample_values ?? null,
    // The DB CHECK refuses a carousel document on any other header type,
    // so this is deliberately gated rather than passed through.
    carousel: payload.header_type === 'carousel' ? (payload.carousel ?? null) : null,
    status: extras.status,
    meta_template_id: extras.metaTemplateId,
    submission_error: extras.submissionError,
    // Clear stale rejection_reason whenever we re-submit; the
    // webhook will set it again if Meta still rejects.
    rejection_reason: extras.submissionError ? null : null,
    last_submitted_at: new Date().toISOString(),
  }
}

async function findExistingTemplateId(
  supabase: SupabaseClient,
  row: ReturnType<typeof buildUpsertRow>,
): Promise<{
  id: string | null
  error: { message: string; code?: string } | null
}> {
  // Match in the same priority order as /api/whatsapp/templates/sync:
  // 1. Current WABA + meta_template_id (e.g. webhook stub already landed)
  if (row.meta_template_id) {
    const { data: byMeta, error: metaErr } = await supabase
      .from('message_templates')
      .select('id')
      .eq('account_id', row.account_id)
      .eq('waba_id', row.waba_id)
      .eq('meta_template_id', row.meta_template_id)
      .maybeSingle()
    if (metaErr) return { id: null, error: metaErr }
    if (byMeta?.id) return { id: byMeta.id, error: null }
  }

  // 2. Current WABA + (name, language) (draft/retry/soft-removed row)
  const { data: byName, error: nameErr } = await supabase
    .from('message_templates')
    .select('id')
    .eq('account_id', row.account_id)
    .eq('waba_id', row.waba_id)
    .eq('name', row.name)
    .eq('language', row.language)
    .maybeSingle()
  if (nameErr) return { id: null, error: nameErr }
  if (byName?.id) return { id: byName.id, error: null }

  // 3. Legacy (waba_id IS NULL) + meta_template_id (adoption)
  if (row.meta_template_id) {
    const { data: legacy, error: legacyErr } = await supabase
      .from('message_templates')
      .select('id')
      .eq('account_id', row.account_id)
      .is('waba_id', null)
      .eq('meta_template_id', row.meta_template_id)
      .maybeSingle()
    if (legacyErr) return { id: null, error: legacyErr }
    if (legacy?.id) return { id: legacy.id, error: null }
  }

  return { id: null, error: null }
}

async function upsertTemplateRow(
  supabase: SupabaseClient,
  row: ReturnType<typeof buildUpsertRow>,
) {
  // PostgREST's `.upsert(..., { onConflict: 'waba_id,name,language' })`
  // emits ON CONFLICT without a WHERE predicate, which Postgres rejects
  // (42P10) against the partial unique index
  // `idx_message_templates_waba_name_lang` (`WHERE waba_id IS NOT NULL`).
  // Match the existing row explicitly and fall back to an update if a
  // concurrent webhook stub or sync wins the insert race (23505).
  const lookup = await findExistingTemplateId(supabase, row)
  if (lookup.error) return { data: null, error: lookup.error }

  if (lookup.id) {
    return supabase
      .from('message_templates')
      .update(row)
      .eq('id', lookup.id)
      .eq('account_id', row.account_id)
      .select()
      .single()
  }

  const inserted = await supabase
    .from('message_templates')
    .insert(row)
    .select()
    .single()

  if (inserted.error && inserted.error.code === '23505') {
    const retry = await findExistingTemplateId(supabase, row)
    if (retry.error) return { data: null, error: retry.error }
    if (retry.id) {
      return supabase
        .from('message_templates')
        .update(row)
        .eq('id', retry.id)
        .eq('account_id', row.account_id)
        .select()
        .single()
    }
  }

  return inserted
}

/**
 * Submit a template to Meta for approval AND persist it locally.
 *
 * Auth → fetch whatsapp_config → validate → (DRY_RUN short-circuit) →
 * POST to Meta → upsert local row by (user_id, name, language) with
 * status, meta_template_id, sample_values, last_submitted_at.
 *
 * When WHATSAPP_TEMPLATES_DRY_RUN=true, we skip the network call and
 * insert a row with a synthetic `dry-run-<uuid>` meta_template_id so
 * CI / local dev can exercise the full UI without a real Meta App.
 *
 * On the Meta side this is a one-way trip — a row can only be
 * submitted; editing or deleting requires hsm_id and lives in PR 4.
 */
export async function POST(request: Request) {
  try {
    // Message templates are settings-class data: `canEditSettings` and the
    // message_templates_insert/update RLS policies (migration 017) both
    // require 'admin'. Resolving account_id off the profile only proved
    // membership, so a viewer or agent could push a template to Meta for
    // approval — an external side effect RLS can't roll back — before the
    // local upsert was refused.
    const { supabase, accountId, userId } = await requireRole('admin')

    let payload: TemplatePayload
    try {
      payload = (await request.json()) as TemplatePayload
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
    }

    if (payload.category === 'Authentication') {
      return NextResponse.json(
        {
          error:
            'AUTHENTICATION templates are not yet supported here — create them in Meta WhatsApp Manager and use "Sync from Meta".',
        },
        { status: 400 },
      )
    }

    try {
      validateTemplatePayload(payload)
      validateCarouselSubmission(payload)
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : 'Validation failed.' },
        { status: 400 },
      )
    }

    const dryRun =
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === 'true' ||
      process.env.WHATSAPP_TEMPLATES_DRY_RUN === '1'

    let wabaId = 'dry-run-waba'
    if (!dryRun) {
      const { data: cfg } = await supabase
        .from('whatsapp_config')
        .select('waba_id')
        .eq('account_id', accountId)
        .maybeSingle()
      if (cfg?.waba_id) wabaId = cfg.waba_id
    }

    // Plan enforcement (Part 4): templates are a counted, gated resource
    // (rejected rows are excluded from the count inside getEntitlements, so
    // a Meta rejection never wastes a slot). Only a NEW template consumes a
    // slot — re-submitting/editing one that already exists must not be
    // blocked merely because the account is at its cap.
    const { data: existingTemplate } = await supabase
      .from('message_templates')
      .select('id')
      .eq('account_id', accountId)
      .eq('waba_id', wabaId)
      .eq('name', payload.name)
      .eq('language', payload.language)
      .is('removed_at', null)
      .maybeSingle()
    if (!existingTemplate) {
      const limit = await checkLimit(accountId, 'templates')
      if (!limit.allowed) return NextResponse.json(limit, { status: 403 })
    }

    let metaTemplateId: string
    let metaStatus: string

    if (dryRun) {
      metaTemplateId = `dry-run-${crypto.randomUUID()}`
      metaStatus = 'PENDING'
    } else {
      const { data: config, error: configError } = await supabase
        .from('whatsapp_config')
        .select('*')
        .eq('account_id', accountId)
        .single()
      if (configError || !config) {
        return NextResponse.json(
          {
            error:
              'WhatsApp not configured. Connect your WhatsApp Business account in Settings first.',
          },
          { status: 400 },
        )
      }
      if (!config.waba_id) {
        return NextResponse.json(
          {
            error:
              'WABA (WhatsApp Business Account) ID missing. Re-connect your account in Settings.',
          },
          { status: 400 },
        )
      }
      wabaId = config.waba_id

      const accessToken = decrypt(config.access_token)

      // Media headers (image/video/document) need a Resumable-Upload
      // handle (Meta rejects a plain URL at creation). Derive it from
      // header_media_url before building the payload. Surfaces a 400 with
      // an actionable message (missing META_APP_ID, unreachable URL,
      // wrong type/size).
      try {
        await ensureMediaHeaderHandle(payload, accessToken)
        // A carousel has one such sample per card; both helpers are a
        // no-op for the other's header type.
        await ensureCarouselCardHandles(payload, accessToken)
      } catch (e) {
        return NextResponse.json(
          { error: e instanceof Error ? e.message : 'Header media upload failed.' },
          { status: 400 },
        )
      }

      const metaPayload = buildMetaTemplatePayload(payload)
      try {
        const meta = await submitMessageTemplate({
          wabaId: config.waba_id,
          accessToken,
          payload: metaPayload,
        })
        metaTemplateId = meta.id
        metaStatus = meta.status
      } catch (e) {
        const message = e instanceof Error ? e.message : 'Meta submit failed.'
        // Persist the failure so the user can retry; row stays DRAFT
        // until they fix and re-submit.
        await upsertTemplateRow(
          supabase,
          buildUpsertRow(accountId, userId, wabaId, payload, {
            status: 'DRAFT',
            metaTemplateId: null,
            submissionError: message,
          }),
        )
        const isRateLimit = /\b429\b/.test(message)
        return NextResponse.json(
          {
            error: isRateLimit
              ? 'Meta rate limit hit (100 template creates per hour). Try again later.'
              : message,
          },
          { status: isRateLimit ? 429 : 502 },
        )
      }
    }

    const { data: row, error: upsertErr } = await upsertTemplateRow(
      supabase,
      buildUpsertRow(accountId, userId, wabaId, payload, {
        status: normalizeStatus(metaStatus),
        metaTemplateId,
        submissionError: null,
      }),
    )

    if (upsertErr) {
      // The submit succeeded on Meta's side but we failed to persist
      // locally. That's a data-drift state — surface the meta_template_id
      // so the user can recover via "Sync from Meta".
      return NextResponse.json(
        {
          error: `Submitted to Meta but failed to save locally: ${upsertErr.message}. Run "Sync from Meta" to recover.`,
          meta_template_id: metaTemplateId,
        },
        { status: 500 },
      )
    }

    return NextResponse.json({
      success: true,
      template: row,
      dry_run: dryRun,
    })
  } catch (error) {
    // Auth failures map to 401/403. Handled before the generic branch
    // below, which surfaces `error.message` as a 500 — reporting "you
    // aren't an admin" as a template submission failure would send the
    // user chasing the wrong problem.
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error)
    }
    console.error('Error submitting template:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : 'Failed to submit template.',
      },
      { status: 500 },
    )
  }
}
