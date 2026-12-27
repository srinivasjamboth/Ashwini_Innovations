/**
 * Client-side reads and sync helpers for WhatsApp Forms/Flows.
 *
 * Includes WABA-keyed client caching and last-synced tracking so switching
 * accounts clears stale lists immediately and never flashes another WABA's
 * forms.
 */

import type { PublishedFlowOption, WhatsAppFlow } from '@/types';

const FORMS_SYNC_META_PREFIX = 'wa_forms_last_synced:';
const FORMS_CACHE_PREFIX = 'wa_forms_cache:';
const PUBLISHED_CACHE_PREFIX = 'wa_forms_published_cache:';
const AUTO_SYNC_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

export interface FlowsListResponse {
  flows: WhatsAppFlow[];
  waba_id: string | null;
  connected: boolean;
  message?: string;
}

export interface PublishedFlowsResponse {
  flows: PublishedFlowOption[];
  waba_id: string | null;
  connected: boolean;
  message?: string;
}

export interface SyncFlowsResponse {
  success: boolean;
  total: number;
  inserted: number;
  updated: number;
  adopted: number;
  legacy: number;
  removed: number;
  waba_id: string;
  waba_changed: boolean;
  synced_at: string;
  truncated: boolean;
  errors: { meta_flow_id: string; name: string; message: string }[];
}

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function clearFormsCaches(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (
        k &&
        (k.startsWith(FORMS_CACHE_PREFIX) ||
          k.startsWith(PUBLISHED_CACHE_PREFIX) ||
          k.startsWith(FORMS_SYNC_META_PREFIX))
      ) {
        keys.push(k);
      }
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    // Ignore storage errors (private browsing / quota).
  }
}

export function getFormsLastSyncedAt(wabaId: string | null): string | null {
  if (!wabaId) return null;
  return getStorage()?.getItem(`${FORMS_SYNC_META_PREFIX}${wabaId}`) ?? null;
}

export function shouldAutoSyncForms(wabaId: string | null): boolean {
  if (!wabaId) return false;
  const raw = getFormsLastSyncedAt(wabaId);
  if (!raw) return true;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts > AUTO_SYNC_MAX_AGE_MS;
}

export function readCachedPublishedFlows(wabaId: string | null): PublishedFlowOption[] | null {
  if (!wabaId) return null;
  try {
    const raw = getStorage()?.getItem(`${PUBLISHED_CACHE_PREFIX}${wabaId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PublishedFlowOption[]) : null;
  } catch {
    return null;
  }
}

function writeCachedPublishedFlows(wabaId: string | null, flows: PublishedFlowOption[]): void {
  if (!wabaId) return;
  try {
    getStorage()?.setItem(`${PUBLISHED_CACHE_PREFIX}${wabaId}`, JSON.stringify(flows));
  } catch {
    // Ignore storage errors.
  }
}

export async function fetchWhatsAppFlowsWithMeta(): Promise<FlowsListResponse> {
  const res = await fetch('/api/whatsapp-flows', { cache: 'no-store' });
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as Partial<FlowsListResponse>;
  const wabaId = body.waba_id ?? null;
  const flows = body.flows ?? [];
  try {
    if (wabaId) getStorage()?.setItem(`${FORMS_CACHE_PREFIX}${wabaId}`, JSON.stringify(flows));
  } catch {
    // Ignore storage errors.
  }
  return {
    flows,
    waba_id: wabaId,
    connected: body.connected ?? Boolean(wabaId),
    message: body.message,
  };
}

export async function fetchWhatsAppFlows(): Promise<WhatsAppFlow[]> {
  const result = await fetchWhatsAppFlowsWithMeta();
  return result.flows;
}

/**
 * Published Flows only — the shape a template's Form button and the
 * automation Form node need. Throws on failure rather than returning `[]`.
 */
export async function fetchPublishedFlowsWithMeta(): Promise<PublishedFlowsResponse> {
  const res = await fetch('/api/whatsapp-flows/published', { cache: 'no-store' });
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as Partial<PublishedFlowsResponse>;
  const wabaId = body.waba_id ?? null;
  const flows = body.flows ?? [];
  writeCachedPublishedFlows(wabaId, flows);
  return {
    flows,
    waba_id: wabaId,
    connected: body.connected ?? Boolean(wabaId),
    message: body.message,
  };
}

export async function fetchPublishedFlows(): Promise<PublishedFlowOption[]> {
  const result = await fetchPublishedFlowsWithMeta();
  return result.flows;
}

export async function syncWhatsAppFlows(): Promise<SyncFlowsResponse> {
  const res = await fetch('/api/whatsapp-flows/sync', { method: 'POST' });
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as SyncFlowsResponse;
  if (body.waba_changed) {
    clearFormsCaches();
  }
  try {
    if (body.waba_id && body.synced_at) {
      getStorage()?.setItem(`${FORMS_SYNC_META_PREFIX}${body.waba_id}`, body.synced_at);
    }
  } catch {
    // Ignore storage errors.
  }
  return body;
}

/** Server error text when present, otherwise a status-shaped fallback. */
async function readError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  if (typeof body?.error === 'string' && body.error) return body.error;
  return `Request failed (${res.status})`;
}
