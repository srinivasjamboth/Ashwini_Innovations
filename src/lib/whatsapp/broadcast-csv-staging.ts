// ============================================================
// Server-side helpers for staged broadcast CSV uploads.
//
// Security rules:
//   - Every query is scoped to `accountId` (never trust client IDs).
//   - Never log CSV cell values.
//   - Validate every mapped `csv_column` key against `upload.headers`.
//   - Page through rows in chunks so 50,000-row uploads stay bounded.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  extractTemplateVariableScopes,
  findMissingCsvColumns,
  resolveAllScopesForRecipient,
  type BroadcastCsvHeader,
  type MissingCsvColumn,
  type VariableMapping,
} from '@/lib/broadcast-csv-variables';
import { resolveGroupContactIds } from '@/lib/contacts/group-api';
import { normalizeKey } from '@/lib/contacts/dedupe';
import type { Contact, MessageTemplate } from '@/types';

export interface StagedUploadRow {
  id: string;
  account_id: string;
  broadcast_id: string | null;
  file_name: string;
  headers: BroadcastCsvHeader[];
  header_warnings: string[];
  row_count: number;
  valid_row_count: number;
  unique_number_count: number;
  repeated_row_count: number;
  invalid_row_count: number;
  expires_at: string;
  created_at: string;
}

export interface StagedUploadStats {
  totalRows: number;
  validRows: number;
  uniqueNumbers: number;
  repeatedRows: number;
  invalidRows: number;
  existingContacts: number;
  newContacts: number;
  excludedRows: number;
}

export interface SkippedRecipientItem {
  row: number;
  phone: string;
  source: 'csv' | 'contact';
  variable: string;
  reason: string;
}

export interface StagedReviewSummary {
  totalRows: number;
  validPhoneRows: number;
  invalidPhoneRows: number;
  excludedRows: number;
  csvReadyCount: number;
  nonCsvRecipientCount: number;
  nonCsvReadyCount: number;
  readyCount: number;
  skippedCount: number;
  skippedPreview: SkippedRecipientItem[];
  skippedTruncated: boolean;
  missingColumns: MissingCsvColumn[];
  stats: StagedUploadStats;
}

const DB_PAGE_SIZE = 1000;
const IN_CHUNK = 500;
const SKIPPED_PREVIEW_CAP = 200;

/** Best-effort purge of abandoned staged uploads older than 7 days. */
export async function cleanupExpiredUploads(db: SupabaseClient): Promise<void> {
  try {
    await db.rpc('cleanup_expired_broadcast_csv_uploads');
  } catch {
    // Non-fatal: never block uploads if cleanup RPC isn't available yet.
  }
}

/**
 * Fetch an upload's metadata row scoped strictly to `accountId`.
 */
export async function getStagedUpload(
  db: SupabaseClient,
  accountId: string,
  uploadId: string,
): Promise<StagedUploadRow | null> {
  const { data, error } = await db
    .from('broadcast_csv_uploads')
    .select(
      'id, account_id, broadcast_id, file_name, headers, header_warnings, row_count, valid_row_count, unique_number_count, repeated_row_count, invalid_row_count, expires_at, created_at',
    )
    .eq('id', uploadId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (error || !data) return null;
  return {
    ...(data as StagedUploadRow),
    headers: Array.isArray(data.headers) ? (data.headers as BroadcastCsvHeader[]) : [],
    header_warnings: Array.isArray(data.header_warnings)
      ? (data.header_warnings as string[])
      : [],
  };
}

/**
 * Compute upload statistics directly in the database (RPC first,
 * paged fallback if unavailable).
 */
export async function computeUploadStats(
  db: SupabaseClient,
  uploadId: string,
  accountId: string,
  excludeTagIds: string[] = [],
): Promise<StagedUploadStats> {
  try {
    const { data, error } = await db.rpc('compute_broadcast_csv_stats', {
      p_upload_id: uploadId,
      p_account_id: accountId,
      p_exclude_tag_ids: excludeTagIds,
    });
    if (!error && Array.isArray(data) && data.length > 0) {
      const r = data[0] as Record<string, number>;
      return {
        totalRows: Number(r.total_rows ?? 0),
        validRows: Number(r.valid_rows ?? 0),
        uniqueNumbers: Number(r.unique_numbers ?? 0),
        repeatedRows: Number(r.repeated_rows ?? 0),
        invalidRows: Number(r.invalid_rows ?? 0),
        existingContacts: Number(r.existing_contacts ?? 0),
        newContacts: Number(r.new_contacts ?? 0),
        excludedRows: Number(r.excluded_rows ?? 0),
      };
    }
  } catch {
    // Fallback below.
  }

  // Fallback paged scan (still server-side, never sends rows to browser)
  const validPhones = new Set<string>();
  let totalRows = 0;
  let validRows = 0;
  let invalidRows = 0;
  const phoneOccurrences = new Map<string, number>();

  for (let offset = 0; ; offset += DB_PAGE_SIZE) {
    const { data: rows, error } = await db
      .from('broadcast_csv_upload_rows')
      .select('is_valid, phone_normalized')
      .eq('upload_id', uploadId)
      .eq('account_id', accountId)
      .order('row_number', { ascending: true })
      .range(offset, offset + DB_PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to read staged CSV rows: ${error.message}`);
    const batch = rows ?? [];
    if (batch.length === 0) break;

    for (const r of batch) {
      totalRows += 1;
      if (r.is_valid && r.phone_normalized) {
        validRows += 1;
        validPhones.add(r.phone_normalized);
        phoneOccurrences.set(
          r.phone_normalized,
          (phoneOccurrences.get(r.phone_normalized) ?? 0) + 1,
        );
      } else {
        invalidRows += 1;
      }
    }
    if (batch.length < DB_PAGE_SIZE) break;
  }

  const allKeys = [...validPhones];
  const existingKeys = new Set<string>();
  for (let i = 0; i < allKeys.length; i += IN_CHUNK) {
    const { data } = await db
      .from('contacts')
      .select('phone_normalized')
      .eq('account_id', accountId)
      .in('phone_normalized', allKeys.slice(i, i + IN_CHUNK));
    for (const c of data ?? []) {
      if (c.phone_normalized) existingKeys.add(c.phone_normalized);
    }
  }

  let excludedRows = 0;
  if (excludeTagIds.length > 0 && allKeys.length > 0) {
    const excludedContactIds = await loadExcludedContactIds(db, excludeTagIds);
    const excludedPhones = await loadPhonesForContactIds(db, accountId, excludedContactIds);
    for (const phone of excludedPhones) {
      excludedRows += phoneOccurrences.get(phone) ?? 0;
    }
  }

  return {
    totalRows,
    validRows,
    uniqueNumbers: validPhones.size,
    repeatedRows: Math.max(0, validRows - validPhones.size),
    invalidRows,
    existingContacts: existingKeys.size,
    newContacts: Math.max(0, validPhones.size - existingKeys.size),
    excludedRows,
  };
}

export async function loadExcludedContactIds(
  db: SupabaseClient,
  excludeTagIds: string[],
): Promise<Set<string>> {
  const excluded = new Set<string>();
  if (excludeTagIds.length === 0) return excluded;
  const { data } = await db
    .from('contact_tags')
    .select('contact_id')
    .in('tag_id', excludeTagIds);
  for (const r of data ?? []) {
    if (r.contact_id) excluded.add(r.contact_id);
  }
  return excluded;
}

async function loadPhonesForContactIds(
  db: SupabaseClient,
  accountId: string,
  contactIds: Set<string>,
): Promise<Set<string>> {
  const phones = new Set<string>();
  const ids = [...contactIds];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data } = await db
      .from('contacts')
      .select('phone_normalized, phone')
      .eq('account_id', accountId)
      .in('id', ids.slice(i, i + IN_CHUNK));
    for (const c of data ?? []) {
      const k = c.phone_normalized || normalizeKey(c.phone ?? '');
      if (k) phones.add(k);
    }
  }
  return phones;
}

export async function loadContactsByPhones(
  db: SupabaseClient,
  accountId: string,
  phones: string[],
): Promise<Map<string, Contact>> {
  const map = new Map<string, Contact>();
  for (let i = 0; i < phones.length; i += IN_CHUNK) {
    const slice = phones.slice(i, i + IN_CHUNK);
    const { data, error } = await db
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .in('phone_normalized', slice);
    if (error) throw new Error(`Failed to load contacts: ${error.message}`);
    for (const c of (data ?? []) as Contact[]) {
      const k = c.phone_normalized || normalizeKey(c.phone ?? '');
      if (k) map.set(k, c);
    }
  }
  return map;
}

export async function loadCustomValuesMap(
  db: SupabaseClient,
  contactIds: string[],
): Promise<Map<string, Map<string, string>>> {
  const index = new Map<string, Map<string, string>>();
  if (contactIds.length === 0) return index;
  const unique = [...new Set(contactIds)];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const { data } = await db
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', unique.slice(i, i + IN_CHUNK));
    for (const row of data ?? []) {
      const bucket = index.get(row.contact_id) ?? new Map<string, string>();
      bucket.set(row.custom_field_id, row.value ?? '');
      index.set(row.contact_id, bucket);
    }
  }
  return index;
}

/**
 * Load all distinct non-CSV group members whose normalized phone does NOT
 * appear in the uploaded CSV valid phones.
 */
export async function loadMixedGroupContacts(
  db: SupabaseClient,
  accountId: string,
  groupIds: string[],
  excludeContactIds: Set<string>,
  csvValidPhones: Set<string>,
): Promise<Contact[]> {
  if (groupIds.length === 0) return [];
  const memberIds = await resolveGroupContactIds(db, groupIds);
  const filteredIds = memberIds.filter((id) => !excludeContactIds.has(id));
  const out: Contact[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < filteredIds.length; i += IN_CHUNK) {
    const { data, error } = await db
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .in('id', filteredIds.slice(i, i + IN_CHUNK));
    if (error) throw new Error(`Failed to fetch group contacts: ${error.message}`);
    for (const c of (data ?? []) as Contact[]) {
      if (seen.has(c.id)) continue;
      const phoneKey = c.phone_normalized || normalizeKey(c.phone ?? '');
      if (phoneKey && csvValidPhones.has(phoneKey)) continue;
      seen.add(c.id);
      out.push(c);
    }
  }

  return out;
}

/**
 * Load the currently connected WABA's approved template by ID or name+language.
 */
export async function loadApprovedWabaTemplate(
  db: SupabaseClient,
  accountId: string,
  templateIdOrName: { id?: string; name?: string; language?: string },
): Promise<MessageTemplate | null> {
  const { data: cfg } = await db
    .from('whatsapp_config')
    .select('waba_id')
    .eq('account_id', accountId)
    .maybeSingle();

  const wabaId = (cfg as { waba_id?: string | null } | null)?.waba_id ?? null;
  if (!wabaId) return null;

  let q = db
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('waba_id', wabaId)
    .is('removed_at', null)
    .eq('status', 'APPROVED');

  if (templateIdOrName.id) {
    q = q.eq('id', templateIdOrName.id);
  } else if (templateIdOrName.name) {
    q = q.eq('name', templateIdOrName.name);
    if (templateIdOrName.language) {
      q = q.eq('language', templateIdOrName.language);
    }
  } else {
    return null;
  }

  const { data } = await q.limit(1).maybeSingle();
  return (data as MessageTemplate | null) ?? null;
}

/**
 * Collect distinct valid normalized phones for an upload.
 */
export async function loadValidNormalizedPhones(
  db: SupabaseClient,
  accountId: string,
  uploadId: string,
): Promise<Set<string>> {
  const phones = new Set<string>();
  for (let offset = 0; ; offset += DB_PAGE_SIZE) {
    const { data, error } = await db
      .from('broadcast_csv_upload_rows')
      .select('phone_normalized')
      .eq('upload_id', uploadId)
      .eq('account_id', accountId)
      .eq('is_valid', true)
      .order('row_number', { ascending: true })
      .range(offset, offset + DB_PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to scan staged phones: ${error.message}`);
    const batch = data ?? [];
    if (batch.length === 0) break;
    for (const r of batch) {
      if (r.phone_normalized) phones.add(r.phone_normalized);
    }
    if (batch.length < DB_PAGE_SIZE) break;
  }
  return phones;
}

/**
 * Compute full review summary (ready count, skipped rows with row number,
 * variable & reason, mixed-audience non-CSV count, and missing column checks)
 * directly from the database.
 */
export async function reviewStagedUpload(args: {
  db: SupabaseClient;
  accountId: string;
  upload: StagedUploadRow;
  template: Pick<
    MessageTemplate,
    'header_type' | 'header_content' | 'body_text' | 'buttons' | 'sample_values' | 'carousel'
  >;
  variables: Record<string, VariableMapping | undefined>;
  excludeTagIds?: string[];
  mixedGroupIds?: string[];
  collectAllSkipped?: boolean;
}): Promise<{ summary: StagedReviewSummary; allSkipped: SkippedRecipientItem[] }> {
  const {
    db,
    accountId,
    upload,
    template,
    variables,
    excludeTagIds = [],
    mixedGroupIds = [],
    collectAllSkipped = false,
  } = args;

  const scopes = extractTemplateVariableScopes(template);
  const scopeKeys = scopes.map((s) => s.key);
  const missingColumns = findMissingCsvColumns(variables, upload.headers, scopeKeys);

  const stats = await computeUploadStats(db, upload.id, accountId, excludeTagIds);
  const excludeContactIds = await loadExcludedContactIds(db, excludeTagIds);

  const usesContactField = scopes.some((s) => variables[s.key]?.type === 'field');
  const usesCustomField = scopes.some((s) => variables[s.key]?.type === 'custom_field');
  const csvValidPhones =
    mixedGroupIds.length > 0
      ? await loadValidNormalizedPhones(db, accountId, upload.id)
      : new Set<string>();

  const skipped: SkippedRecipientItem[] = [];
  let totalSkippedCount = 0;
  let csvReadyCount = 0;
  let excludedRows = 0;
  let invalidPhoneRows = 0;
  let validPhoneRows = 0;

  const recordSkip = (item: SkippedRecipientItem) => {
    totalSkippedCount += 1;
    if (collectAllSkipped || skipped.length < SKIPPED_PREVIEW_CAP) {
      skipped.push(item);
    }
  };

  for (let offset = 0; ; offset += DB_PAGE_SIZE) {
    const { data: rows, error } = await db
      .from('broadcast_csv_upload_rows')
      .select('row_number, phone_raw, phone_normalized, is_valid, invalid_reason, cells')
      .eq('upload_id', upload.id)
      .eq('account_id', accountId)
      .order('row_number', { ascending: true })
      .range(offset, offset + DB_PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to scan staged rows: ${error.message}`);
    const batch = rows ?? [];
    if (batch.length === 0) break;

    const batchPhones = [
      ...new Set(
        batch
          .filter((r) => r.is_valid && r.phone_normalized)
          .map((r) => r.phone_normalized as string),
      ),
    ];

    const contactsByPhone =
      (usesContactField || usesCustomField || excludeContactIds.size > 0) &&
      batchPhones.length > 0
        ? await loadContactsByPhones(db, accountId, batchPhones)
        : new Map<string, Contact>();

    const customValues =
      usesCustomField && contactsByPhone.size > 0
        ? await loadCustomValuesMap(
            db,
            [...contactsByPhone.values()].map((c) => c.id),
          )
        : new Map<string, Map<string, string>>();

    for (const r of batch) {
      if (!r.is_valid || !r.phone_normalized) {
        invalidPhoneRows += 1;
        recordSkip({
          row: r.row_number,
          phone: r.phone_raw ?? '',
          source: 'csv',
          variable: 'phone',
          reason: r.invalid_reason || 'Invalid phone number',
        });
        continue;
      }

      const contact = contactsByPhone.get(r.phone_normalized) ?? null;
      if (contact && excludeContactIds.has(contact.id)) {
        excludedRows += 1;
        recordSkip({
          row: r.row_number,
          phone: r.phone_raw ?? r.phone_normalized,
          source: 'csv',
          variable: 'audience',
          reason: 'Excluded by tag',
        });
        continue;
      }

      validPhoneRows += 1;

      if (missingColumns.length > 0) {
        continue;
      }

      const resolved = resolveAllScopesForRecipient({
        scopes,
        variables,
        source: 'csv',
        contact,
        customValues: contact ? customValues.get(contact.id) : null,
        csvCells: (r.cells ?? {}) as Record<string, string>,
      });

      if (!resolved.ok) {
        recordSkip({
          row: r.row_number,
          phone: r.phone_raw ?? r.phone_normalized,
          source: 'csv',
          variable: resolved.variable,
          reason: resolved.reason,
        });
      } else {
        csvReadyCount += 1;
      }
    }

    if (batch.length < DB_PAGE_SIZE) break;
  }

  // Optional mixed audience (group members not in CSV)
  const mixedContacts =
    mixedGroupIds.length > 0
      ? await loadMixedGroupContacts(
          db,
          accountId,
          mixedGroupIds,
          excludeContactIds,
          csvValidPhones,
        )
      : [];

  let nonCsvReadyCount = 0;
  if (mixedContacts.length > 0 && missingColumns.length === 0) {
    const customValues = usesCustomField
      ? await loadCustomValuesMap(
          db,
          mixedContacts.map((c) => c.id),
        )
      : new Map<string, Map<string, string>>();

    for (const contact of mixedContacts) {
      const resolved = resolveAllScopesForRecipient({
        scopes,
        variables,
        source: 'contact',
        contact,
        customValues: customValues.get(contact.id),
        csvCells: null,
      });
      if (!resolved.ok) {
        recordSkip({
          row: 0,
          phone: contact.phone,
          source: 'contact',
          variable: resolved.variable,
          reason: resolved.reason,
        });
      } else {
        nonCsvReadyCount += 1;
      }
    }
  }

  const summary: StagedReviewSummary = {
    totalRows: stats.totalRows,
    validPhoneRows,
    invalidPhoneRows,
    excludedRows,
    csvReadyCount,
    nonCsvRecipientCount: mixedContacts.length,
    nonCsvReadyCount,
    readyCount: csvReadyCount + nonCsvReadyCount,
    skippedCount: totalSkippedCount,
    skippedPreview: skipped.slice(0, SKIPPED_PREVIEW_CAP),
    skippedTruncated: totalSkippedCount > SKIPPED_PREVIEW_CAP,
    missingColumns,
    stats,
  };

  return { summary, allSkipped: skipped };
}
