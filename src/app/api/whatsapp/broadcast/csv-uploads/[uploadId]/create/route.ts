import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkFeature, checkLimit } from '@/lib/plans/entitlements';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  extractTemplateVariableScopes,
  findMissingCsvColumns,
  readCsvCell,
  resolveAllScopesForRecipient,
  type VariableMapping,
} from '@/lib/broadcast-csv-variables';
import { getGroupNamesByIds } from '@/lib/contacts/group-api';
import { ensureBroadcastSchedulerArmed } from '@/lib/whatsapp/broadcast-scheduler-arm';
import { SCHEDULE_MIN_LEAD_MS } from '@/lib/whatsapp/schedule-time';
import {
  computeUploadStats,
  getStagedUpload,
  loadApprovedWabaTemplate,
  loadContactsByPhones,
  loadCustomValuesMap,
  loadExcludedContactIds,
  loadMixedGroupContacts,
  loadValidNormalizedPhones,
} from '@/lib/whatsapp/broadcast-csv-staging';
import type { Contact } from '@/types';

export const maxDuration = 300;

const DB_PAGE_SIZE = 1000;
const INSERT_BATCH_SIZE = 200;

/**
 * POST /api/whatsapp/broadcast/csv-uploads/[uploadId]/create
 *
 * Server-side broadcast creation & recipient freezing for staged CSV
 * uploads (both Send Now and Schedule, plus optional mixed group
 * audiences).
 *
 * Guarantees:
 *   - Every mapped `csv_column` key is validated server-side against
 *     `upload.headers`.
 *   - Existing contacts are NEVER modified (their stored fields and
 *     attributes stay untouched; the CSV value is used only for this
 *     broadcast send).
 *   - Repeated numbers in the CSV remain separate recipient rows, each
 *     with its own resolved values and `source_row`.
 *   - Blank/missing variable values with no fallback are skipped (never
 *     sent empty).
 *   - Final resolved params (`template_params`, `header_text_param`,
 *     `button_params`, `carousel_params`) are frozen on
 *     `broadcast_recipients`, so scheduled broadcasts send identically
 *     even after staging rows are deleted/expired.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  let createdBroadcastId: string | null = null;
  let userSupabase: SupabaseClient | null = null;

  try {
    const { uploadId } = await params;
    const { supabase, accountId, userId } = await requireRole('agent');
    userSupabase = supabase;

    const rl = checkRateLimit(
      `broadcast-csv-create:${userId}`,
      RATE_LIMITS.broadcast,
    );
    if (!rl.success) return rateLimitResponse(rl);

    const upload = await getStagedUpload(supabase, accountId, uploadId);
    if (!upload) {
      return NextResponse.json(
        { error: 'Staged CSV upload not found or expired.' },
        { status: 404 },
      );
    }

    const body = await request.json().catch(() => ({}));
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const mode: 'now' | 'schedule' =
      body.mode === 'schedule' ? 'schedule' : 'now';
    const scheduledAt =
      typeof body.scheduled_at === 'string' ? body.scheduled_at : null;
    const timezone = typeof body.timezone === 'string' ? body.timezone : null;
    const headerMediaUrl =
      typeof body.header_media_url === 'string' && body.header_media_url.trim()
        ? body.header_media_url.trim()
        : null;
    const rawDelay =
      typeof body.send_delay_ms === 'number' ? Math.floor(body.send_delay_ms) : 0;
    const sendDelayMs = Number.isFinite(rawDelay)
      ? Math.min(60_000, Math.max(0, rawDelay))
      : 0;
    const excludeTagIds = Array.isArray(body.excludeTagIds)
      ? body.excludeTagIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const mixedGroupIds = Array.isArray(body.mixedGroupIds)
      ? body.mixedGroupIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const variables =
      body.variables && typeof body.variables === 'object'
        ? (body.variables as Record<string, VariableMapping | undefined>)
        : {};

    if (!name) {
      return NextResponse.json(
        { error: 'Broadcast name is required.' },
        { status: 400 },
      );
    }

    let scheduledIso: string | null = null;
    if (mode === 'schedule') {
      ensureBroadcastSchedulerArmed();
      const schedFeature = await checkFeature(accountId, 'broadcast_scheduler');
      if (!schedFeature.allowed) {
        return NextResponse.json(schedFeature, { status: 403 });
      }
      const when = scheduledAt ? new Date(scheduledAt) : null;
      if (!when || Number.isNaN(when.getTime())) {
        return NextResponse.json(
          { error: 'Provide a valid scheduled_at date and time.' },
          { status: 400 },
        );
      }
      if (when.getTime() - Date.now() < SCHEDULE_MIN_LEAD_MS) {
        return NextResponse.json(
          {
            error:
              'Scheduled time must be in the future. Use Send Now for an immediate broadcast.',
          },
          { status: 400 },
        );
      }
      scheduledIso = when.toISOString();
    }

    const template = await loadApprovedWabaTemplate(supabase, accountId, {
      id: typeof body.templateId === 'string' ? body.templateId : undefined,
      name: typeof body.templateName === 'string' ? body.templateName : undefined,
      language:
        typeof body.templateLanguage === 'string'
          ? body.templateLanguage
          : undefined,
    });
    if (!template) {
      return NextResponse.json(
        { error: 'Template not available for the connected WhatsApp account.' },
        { status: 404 },
      );
    }

    // Server-side validation of every mapped CSV column key.
    const scopes = extractTemplateVariableScopes(template);
    const missingColumns = findMissingCsvColumns(
      variables,
      upload.headers,
      scopes.map((s) => s.key),
    );
    if (missingColumns.length > 0) {
      return NextResponse.json(
        {
          error: 'One or more variables point to columns not found in the current CSV file.',
          missingColumns,
        },
        { status: 400 },
      );
    }

    // Pre-check plan contacts capacity before creating anything.
    const stats = await computeUploadStats(
      supabase,
      uploadId,
      accountId,
      excludeTagIds,
    );
    if (stats.newContacts > 0) {
      const contactLimit = await checkLimit(
        accountId,
        'contacts',
        stats.newContacts,
      );
      if (!contactLimit.allowed) {
        return NextResponse.json(
          {
            ...contactLimit,
            error: `This CSV has ${stats.newContacts} new contact(s), but your plan has ${contactLimit.remaining} slot(s) remaining.`,
          },
          { status: 403 },
        );
      }
    }

    // Ensure every valid CSV phone has a contact row WITHOUT modifying
    // any existing contact's stored fields or attributes.
    const firstRowNameByPhone = new Map<string, { raw: string; name: string | null }>();
    const excludeContactIds = await loadExcludedContactIds(supabase, excludeTagIds);
    const csvValidPhones = await loadValidNormalizedPhones(
      supabase,
      accountId,
      uploadId,
    );

    const usesCustomField = scopes.some(
      (s) => variables[s.key]?.type === 'custom_field',
    );

    // Resolve recipient payloads in memory before creating the broadcast
    // so we can validate bulk_messages quota and skip empty variables up front.
    const preparedRecipients: Array<{
      contact_id: string | null;
      phone_normalized: string | null;
      source: 'csv' | 'contact';
      source_row?: number;
      template_params: string[];
      header_text_param: string | null;
      button_params: Record<number, string> | null;
      carousel_params: Record<string, unknown> | null;
    }> = [];
    let skippedCount = 0;

    for (let offset = 0; ; offset += DB_PAGE_SIZE) {
      const { data: rows, error } = await supabase
        .from('broadcast_csv_upload_rows')
        .select('row_number, phone_raw, phone_normalized, is_valid, cells')
        .eq('upload_id', uploadId)
        .eq('account_id', accountId)
        .eq('is_valid', true)
        .order('row_number', { ascending: true })
        .range(offset, offset + DB_PAGE_SIZE - 1);
      if (error) {
        throw new Error(`Failed to load staged CSV rows: ${error.message}`);
      }
      const batch = rows ?? [];
      if (batch.length === 0) break;

      const batchPhones = [
        ...new Set(
          batch
            .map((r) => r.phone_normalized as string | null)
            .filter((p): p is string => Boolean(p)),
        ),
      ];
      const contactsByPhone = await loadContactsByPhones(
        supabase,
        accountId,
        batchPhones,
      );
      const customValues =
        usesCustomField && contactsByPhone.size > 0
          ? await loadCustomValuesMap(
              supabase,
              [...contactsByPhone.values()].map((c) => c.id),
            )
          : new Map<string, Map<string, string>>();

      for (const r of batch) {
        const phoneKey = r.phone_normalized as string;
        const cells = (r.cells ?? {}) as Record<string, string>;
        const existing = contactsByPhone.get(phoneKey) ?? null;

        if (existing && excludeContactIds.has(existing.id)) {
          skippedCount += 1;
          continue;
        }

        if (!existing && !firstRowNameByPhone.has(phoneKey)) {
          const rowName = (readCsvCell(cells, 'name') ?? '').trim();
          firstRowNameByPhone.set(phoneKey, {
            raw: r.phone_raw || `+${phoneKey}`,
            name: rowName || null,
          });
        }

        const resolved = resolveAllScopesForRecipient({
          scopes,
          variables,
          source: 'csv',
          contact: existing,
          customValues: existing ? customValues.get(existing.id) : null,
          csvCells: cells,
        });

        if (!resolved.ok) {
          skippedCount += 1;
          continue;
        }

        preparedRecipients.push({
          contact_id: existing?.id ?? null,
          phone_normalized: phoneKey,
          source: 'csv',
          source_row: r.row_number,
          template_params: resolved.bodyParams,
          header_text_param: resolved.headerText,
          button_params: resolved.buttonParams,
          carousel_params: resolved.carouselParams as Record<string, unknown> | null,
        });
      }

      if (batch.length < DB_PAGE_SIZE) break;
    }

    // Optional mixed group audience (members not present in the CSV)
    const mixedContacts =
      mixedGroupIds.length > 0
        ? await loadMixedGroupContacts(
            supabase,
            accountId,
            mixedGroupIds,
            excludeContactIds,
            csvValidPhones,
          )
        : [];
    if (mixedContacts.length > 0) {
      const customValues = usesCustomField
        ? await loadCustomValuesMap(
            supabase,
            mixedContacts.map((c) => c.id),
          )
        : new Map<string, Map<string, string>>();
      for (const c of mixedContacts) {
        const resolved = resolveAllScopesForRecipient({
          scopes,
          variables,
          source: 'contact',
          contact: c,
          customValues: customValues.get(c.id),
          csvCells: null,
        });
        if (!resolved.ok) {
          skippedCount += 1;
          continue;
        }
        preparedRecipients.push({
          contact_id: c.id,
          phone_normalized: c.phone_normalized ?? null,
          source: 'contact',
          template_params: resolved.bodyParams,
          header_text_param: resolved.headerText,
          button_params: resolved.buttonParams,
          carousel_params: resolved.carouselParams as Record<string, unknown> | null,
        });
      }
    }

    if (preparedRecipients.length === 0) {
      return NextResponse.json(
        {
          error:
            'No recipients are ready to send after skipping invalid numbers and empty variables.',
          skippedCount,
        },
        { status: 400 },
      );
    }

    // Check bulk_messages capacity for the exact ready batch.
    const bulkCheck = await checkLimit(
      accountId,
      'bulk_messages',
      preparedRecipients.length,
    );
    if (!bulkCheck.allowed) {
      return NextResponse.json(
        {
          ...bulkCheck,
          error: `This broadcast needs ${preparedRecipients.length} message(s), but your plan has ${bulkCheck.remaining} remaining.`,
        },
        { status: 403 },
      );
    }

    // Create genuinely new contacts (only for phones needed by ready recipients).
    const neededNewPhones = [
      ...new Set(
        preparedRecipients
          .filter((r) => !r.contact_id && r.phone_normalized)
          .map((r) => r.phone_normalized as string),
      ),
    ];

    const newContactIdByPhone = new Map<string, string>();
    if (neededNewPhones.length > 0) {
      const inserts = neededNewPhones.map((phoneKey) => {
        const meta = firstRowNameByPhone.get(phoneKey);
        return {
          user_id: userId,
          account_id: accountId,
          phone: meta?.raw || `+${phoneKey}`,
          name: meta?.name ?? null,
          source: 'csv_upload',
        };
      });

      for (let i = 0; i < inserts.length; i += INSERT_BATCH_SIZE) {
        const batch = inserts.slice(i, i + INSERT_BATCH_SIZE);
        const { data: inserted, error: insertErr } = await supabase
          .from('contacts')
          .insert(batch)
          .select('id, phone_normalized');

        if (!insertErr && inserted) {
          for (const c of inserted) {
            if (c.phone_normalized) newContactIdByPhone.set(c.phone_normalized, c.id);
          }
        } else {
          // Concurrent insert fallback (ignore 23505)
          for (const row of batch) {
            const { data: single, error: singleErr } = await supabase
              .from('contacts')
              .insert(row)
              .select('id, phone_normalized')
              .single();
            if (!singleErr && single?.phone_normalized) {
              newContactIdByPhone.set(single.phone_normalized, single.id);
            }
          }
        }
      }

      const stillMissing = neededNewPhones.filter(
        (p) => !newContactIdByPhone.has(p),
      );
      if (stillMissing.length > 0) {
        const reread = await loadContactsByPhones(
          supabase,
          accountId,
          stillMissing,
        );
        for (const [k, c] of reread.entries()) {
          newContactIdByPhone.set(k, c.id);
        }
      }
    }

    const finalRecipients = preparedRecipients
      .map((r) => ({
        ...r,
        contact_id:
          r.contact_id ??
          (r.phone_normalized ? newContactIdByPhone.get(r.phone_normalized) ?? null : null),
      }))
      .filter((r): r is typeof r & { contact_id: string } => Boolean(r.contact_id));

    if (finalRecipients.length === 0) {
      return NextResponse.json(
        { error: 'Failed to resolve contact records for recipients.' },
        { status: 500 },
      );
    }

    const groupSnapshot =
      mixedGroupIds.length > 0
        ? await getGroupNamesByIds(supabase, mixedGroupIds)
        : [];

    const { data: broadcast, error: broadcastErr } = await supabase
      .from('broadcasts')
      .insert({
        user_id: userId,
        account_id: accountId,
        name,
        template_name: template.name,
        template_language: template.language ?? 'en_US',
        template_variables: variables,
        audience_filter: {
          type: 'csv',
          csvUploadId: upload.id,
          csvFileName: upload.file_name,
          excludeTagIds,
          ...(mixedGroupIds.length > 0
            ? { mixedGroupIds, groupNames: groupSnapshot }
            : {}),
        },
        status: mode === 'schedule' ? 'scheduled' : 'sending',
        ...(mode === 'schedule' && scheduledIso
          ? { scheduled_at: scheduledIso, scheduled_tz: timezone }
          : {}),
        header_media_url: headerMediaUrl,
        send_delay_ms: sendDelayMs,
        total_recipients: finalRecipients.length,
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        replied_count: 0,
        failed_count: 0,
      })
      .select('id')
      .single();

    if (broadcastErr || !broadcast) {
      return NextResponse.json(
        {
          error: `Failed to create broadcast: ${broadcastErr?.message ?? 'unknown error'}`,
        },
        { status: 500 },
      );
    }
    createdBroadcastId = broadcast.id as string;

    for (let i = 0; i < finalRecipients.length; i += INSERT_BATCH_SIZE) {
      const batch = finalRecipients.slice(i, i + INSERT_BATCH_SIZE).map((r) => ({
        broadcast_id: createdBroadcastId,
        contact_id: r.contact_id,
        status: 'pending' as const,
        source: r.source,
        ...(r.source_row != null ? { source_row: r.source_row } : {}),
        template_params: r.template_params,
        ...(r.header_text_param != null
          ? { header_text_param: r.header_text_param }
          : {}),
        ...(r.button_params ? { button_params: r.button_params } : {}),
        ...(r.carousel_params ? { carousel_params: r.carousel_params } : {}),
      }));

      const { error: recErr } = await supabase
        .from('broadcast_recipients')
        .insert(batch);
      if (recErr) {
        await supabase.from('broadcasts').delete().eq('id', createdBroadcastId);
        createdBroadcastId = null;
        return NextResponse.json(
          { error: `Failed to insert recipients: ${recErr.message}` },
          { status: 500 },
        );
      }
    }

    // Link upload to broadcast (keeps audit metadata; scheduled sends do
    // NOT rely on staged rows because every value is frozen above).
    await supabase
      .from('broadcast_csv_uploads')
      .update({
        broadcast_id: createdBroadcastId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', upload.id)
      .eq('account_id', accountId);

    const broadcastId = createdBroadcastId;
    createdBroadcastId = null;

    return NextResponse.json(
      {
        success: true,
        broadcast_id: broadcastId,
        readyCount: finalRecipients.length,
        skippedCount,
        ...(mode === 'schedule' ? { scheduled_at: scheduledIso } : {}),
      },
      { status: 201 },
    );
  } catch (error) {
    if (createdBroadcastId && userSupabase) {
      await userSupabase.from('broadcasts').delete().eq('id', createdBroadcastId);
    }
    return toErrorResponse(error);
  }
}
