// ============================================================
// Broadcast resume / retry (issue #472).
//
// The dashboard wizard drives its own send loop from the browser tab
// that started the campaign, so closing the tab abandons the campaign
// mid-flight: the remaining recipients stay 'pending' and the
// broadcast sits in 'sending' forever. This module is the recovery —
// and the same machinery answers the reporter's other two asks,
// "reprocess pending" and "reprocess failed".
//
// It deliberately reuses `deliverBroadcast` rather than growing a
// second fan-out loop: same phone-variant retry, same per-recipient
// stamping, same trigger-owned counts.
//
// What it does NOT do is move the *initial* send server-side. The
// wizard still owns that; this makes an abandoned one recoverable.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { BroadcastError, type BroadcastPlan } from '@/lib/whatsapp/broadcast-core';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { isMissingColumnError } from '@/lib/whatsapp/template-render';
import { parseCarouselSendValues } from '@/lib/whatsapp/carousel';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';

/** Which recipients a resume pass picks up. */
export type ResumeScope = 'pending' | 'failed' | 'all';

export const RESUME_SCOPES: readonly ResumeScope[] = [
  'pending',
  'failed',
  'all',
];

/**
 * Recipients delivered per resume request. One pass runs inside
 * `after()`, so it is bounded by the host's function timeout — the cap
 * keeps a 5 000-recipient backlog from being one un-completable unit
 * of work. Whatever is left stays 'pending' and the caller is told how
 * many, so the UI can offer Resume again. Matches the public API's
 * per-request recipient cap.
 */
export const RESUME_MAX_PER_REQUEST = 1000;

/**
 * Wall-clock budget for a single pass. When a broadcast carries a
 * per-recipient `send_delay_ms`, deliverBroadcast sleeps between sends,
 * so the recipients one pass can handle is bounded by TIME, not just the
 * 1 000 count cap — otherwise a 10 s delay × 1 000 recipients would run
 * ~2.8 h inside one request and blow the function timeout. Whatever
 * doesn't fit stays 'pending' and is picked up by the next pass/tick or a
 * Resume click. `EST_SEND_MS` is a conservative allowance for the Meta
 * round-trip itself on top of the configured delay.
 */
const RESUME_PASS_WALL_BUDGET_MS = 120_000;
const EST_SEND_MS = 500;

/**
 * Recipients a single pass may take, given the configured per-recipient
 * delay. With no delay this is the plain count cap (unchanged behaviour).
 */
function passCapForDelay(sendDelayMs: number): number {
  if (sendDelayMs <= 0) return RESUME_MAX_PER_REQUEST;
  const byTime = Math.floor(
    RESUME_PASS_WALL_BUDGET_MS / (sendDelayMs + EST_SEND_MS),
  );
  return Math.max(1, Math.min(RESUME_MAX_PER_REQUEST, byTime));
}

/**
 * How long a `delivery_locked_at` stamp is honoured before it is read
 * as abandoned. Long enough that a legitimately slow pass is never
 * stolen from, short enough that a crashed one doesn't wedge the
 * campaign until someone touches the database.
 */
export const DELIVERY_LOCK_STALE_MS = 30 * 60 * 1000;

function scopeStatuses(scope: ResumeScope): string[] {
  if (scope === 'pending') return ['pending'];
  if (scope === 'failed') return ['failed'];
  return ['pending', 'failed'];
}

/**
 * Take the delivery lock for a broadcast.
 *
 * One conditional UPDATE, so the claim is atomic: a concurrent caller's
 * WHERE no longer matches and it gets `false`. Returns false when the
 * broadcast doesn't exist on this account, too — the caller treats both
 * as "not yours to run".
 */
export async function claimBroadcastDelivery(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  now: Date = new Date()
): Promise<boolean> {
  const staleCutoff = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS
  ).toISOString();

  const { data, error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: now.toISOString() })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}`)
    .select('id');

  if (error) {
    console.error('[broadcast-resume] claim failed:', error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/** Release the delivery lock. Best-effort; a stale lock self-expires. */
export async function releaseBroadcastDelivery(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const { error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: null })
    .eq('id', broadcastId);
  if (error) {
    console.error('[broadcast-resume] release failed:', error.message);
  }
}

export interface ResumePlan {
  plan: BroadcastPlan;
  /** In-scope recipients left over after the per-request cap. */
  remaining: number;
  /**
   * In-scope rows that can never send because their contact has no
   * usable phone. Stamped 'failed' by {@link planBroadcastResume} so
   * they stop blocking the broadcast's terminal status.
   */
  unsendable: number;
}

interface RecipientRow {
  id: string;
  template_params: unknown;
  /**
   * Frozen per-recipient carousel card values (migration 059). Absent
   * on rows written before the migration and on a database where it has
   * not been applied yet — the loader below degrades to omitting it.
   */
  carousel_params?: unknown;
  /**
   * Frozen per-recipient TEXT header {{1}} value (migration 064).
   */
  header_text_param?: string | null;
  /**
   * Frozen per-recipient URL button {{1}} overrides keyed by button
   * index (migration 064).
   */
  button_params?: unknown;
  contact: { id?: string; phone?: string | null } | { id?: string; phone?: string | null }[] | null;
}

/** Parse untrusted `button_params` JSONB into `Record<number, string>` or null. */
function parseButtonParams(value: unknown): Record<number, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<number, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0) continue;
    if (typeof v === 'string' && v.trim()) out[idx] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Supabase renders an embedded to-one join as an object or a 1-array. */
function contactRow(row: RecipientRow): { id?: string; phone?: string | null } | null {
  const c = Array.isArray(row.contact) ? row.contact[0] : row.contact;
  return c ?? null;
}

function contactPhone(row: RecipientRow): string | null {
  return contactRow(row)?.phone ?? null;
}

/**
 * Build a {@link BroadcastPlan} for the recipients of an existing
 * broadcast that still need sending.
 *
 * Params come off the recipient rows (frozen at plan time by migration
 * 038) rather than being re-resolved from contact data, so a resume
 * sends what the original pass would have sent even if the contact has
 * been edited since.
 *
 * Throws {@link BroadcastError}; the route maps it.
 */
export async function planBroadcastResume(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  scope: ResumeScope
): Promise<ResumePlan> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select(
      'id, user_id, template_name, template_language, send_delay_ms, header_media_url',
    )
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (bcError || !broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }

  const statuses = scopeStatuses(scope);
  const recipientSelect = db
    .from('broadcast_recipients')
    .select(
      'id, template_params, carousel_params, header_text_param, button_params, contact:contacts(id, phone)',
    )
    .eq('broadcast_id', broadcastId)
    .in('status', statuses)
    // Oldest first, so repeated capped passes chew through the backlog
    // in a stable order instead of re-picking the same slice.
    .order('created_at', { ascending: true });
  const { data: rawRows, error: recError } = await recipientSelect;

  let rows: RecipientRow[];
  if (recError) {
    // Graceful fallback when migration 064 (header_text_param / button_params)
    // or migration 059 (carousel_params) has not been applied yet.
    const missing064 =
      isMissingColumnError(recError, 'header_text_param') ||
      isMissingColumnError(recError, 'button_params');
    const missing059 = isMissingColumnError(recError, 'carousel_params');
    if (!missing064 && !missing059) {
      console.error('[broadcast-resume] recipient load failed:', recError.message);
      throw new BroadcastError('internal', 'Failed to load recipients', 500);
    }
    const fallbackSelect = missing059
      ? 'id, template_params, contact:contacts(id, phone)'
      : 'id, template_params, carousel_params, contact:contacts(id, phone)';
    const { data: fallbackRows, error: fallbackError } = await db
      .from('broadcast_recipients')
      .select(fallbackSelect)
      .eq('broadcast_id', broadcastId)
      .in('status', statuses)
      .order('created_at', { ascending: true });
    if (fallbackError) {
      console.error('[broadcast-resume] recipient load failed:', fallbackError.message);
      throw new BroadcastError('internal', 'Failed to load recipients', 500);
    }
    rows = (fallbackRows ?? []) as unknown as RecipientRow[];
  } else {
    rows = (rawRows ?? []) as RecipientRow[];
  }

  // A recipient whose contact has no usable phone can never send. Stamp
  // it failed now: leaving it 'pending' would keep the broadcast in
  // 'sending' forever, which is the very symptom being fixed.
  const sendable: RecipientRow[] = [];
  const unsendable: string[] = [];
  for (const row of rows) {
    const sanitized = sanitizePhoneForMeta(contactPhone(row) ?? '');
    if (isValidE164(sanitized)) sendable.push(row);
    else unsendable.push(row.id);
  }
  if (unsendable.length > 0) {
    await db
      .from('broadcast_recipients')
      .update({
        status: 'failed',
        error_message: 'No valid phone number on contact',
      })
      .in('id', unsendable);
  }

  const sendDelayMs = Math.max(
    0,
    (broadcast as { send_delay_ms?: number }).send_delay_ms ?? 0,
  );
  const slice = sendable.slice(0, passCapForDelay(sendDelayMs));
  const remaining = sendable.length - slice.length;

  if (slice.length === 0) {
    throw new BroadcastError(
      'nothing_to_resume',
      scope === 'failed'
        ? 'This broadcast has no failed recipients to retry'
        : 'This broadcast has no recipients left to send',
      400
    );
  }

  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    broadcast.template_name,
    broadcast.template_language
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before resuming.',
      500
    );
  }

  // Media-header campaigns carry a run-time header URL on the broadcast
  // row (migration 051, same column the scheduler cron reads). Fold it
  // into every planned recipient so an initial send handed to this path
  // — and any later Resume — fires the header faithfully rather than
  // falling back to the template's stored URL. Absent → omit, so the
  // send builder uses the template default (unchanged for text headers).
  const headerOverride = (broadcast as { header_media_url?: string | null })
    .header_media_url ?? null;

  // Carousel campaigns freeze each recipient's card text/URL values on
  // `carousel_params` (migration 059). `deliverBroadcast` stamps the
  // campaign-level card media onto these below.
  const isCarouselTemplate = resolvedTemplate.row?.header_type === 'carousel';

  const plan: BroadcastPlan = {
    broadcastId,
    accountId,
    // Audit owner for inbox-mirror rows; broadcast.user_id is NOT NULL
    // in the DB, the fallback only covers hand-built test fixtures.
    auditUserId: (broadcast as { user_id?: string }).user_id ?? '',
    templateName: broadcast.template_name,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
    templateRow: resolvedTemplate.row,
    sendDelayMs,
    planned: slice.map((row) => {
      const carouselValues = isCarouselTemplate
        ? parseCarouselSendValues(row.carousel_params)
        : null;
      const headerTextParam =
        typeof row.header_text_param === 'string' && row.header_text_param.trim()
          ? row.header_text_param
          : null;
      const buttonParams = parseButtonParams(row.button_params);
      // Merge with the media-header override: a row keeps whichever
      // send-time params apply, and none are invented when absent.
      const messageParams =
        headerOverride || carouselValues || headerTextParam || buttonParams
          ? {
              ...(headerOverride ? { headerMediaUrl: headerOverride } : {}),
              ...(headerTextParam ? { headerText: headerTextParam } : {}),
              ...(buttonParams ? { buttonParams } : {}),
              ...(carouselValues ? { carousel: carouselValues } : {}),
            }
          : undefined;
      return {
        recipientRowId: row.id,
        contactId: contactRow(row)?.id,
        phone: sanitizePhoneForMeta(contactPhone(row) ?? ''),
        params: Array.isArray(row.template_params)
          ? row.template_params.filter((p): p is string => typeof p === 'string')
          : [],
        ...(messageParams ? { messageParams } : {}),
      };
    }),
    rejected: 0,
  };

  return { plan, remaining, unsendable: unsendable.length };
}

/**
 * Put the broadcast back into `sending` for the duration of the pass,
 * so the detail page reads as in-flight rather than as a finished
 * campaign that is quietly still working.
 */
export async function markBroadcastSending(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  await db
    .from('broadcasts')
    .update({ status: 'sending', updated_at: new Date().toISOString() })
    .eq('id', broadcastId);
}
