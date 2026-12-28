import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  escapeCsvCell,
  type VariableMapping,
} from '@/lib/broadcast-csv-variables';
import {
  getStagedUpload,
  loadApprovedWabaTemplate,
  reviewStagedUpload,
} from '@/lib/whatsapp/broadcast-csv-staging';

export const maxDuration = 120;

/**
 * POST /api/whatsapp/broadcast/csv-uploads/[uploadId]/skipped
 *
 * Returns a downloadable RFC-4180 CSV of all skipped rows (invalid
 * phone numbers, excluded contacts, and blank/missing variable skips)
 * with row number, variable name, and reason.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  try {
    const { uploadId } = await params;
    const { supabase, accountId, userId } = await requireRole('agent');

    const rl = checkRateLimit(
      `broadcast-csv-skipped:${userId}`,
      RATE_LIMITS.broadcastCsvMapping,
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

    // When template isn't provided (Step 2 invalid-phone download), export
    // only invalid phone rows straight from DB.
    if (!body.templateId && !body.templateName) {
      const lines = ['row,phone,reason'];
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase
          .from('broadcast_csv_upload_rows')
          .select('row_number, phone_raw, invalid_reason')
          .eq('upload_id', uploadId)
          .eq('account_id', accountId)
          .eq('is_valid', false)
          .order('row_number', { ascending: true })
          .range(offset, offset + 999);
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        const batch = data ?? [];
        if (batch.length === 0) break;
        for (const r of batch) {
          lines.push(
            [
              escapeCsvCell(r.row_number),
              escapeCsvCell(r.phone_raw ?? ''),
              escapeCsvCell(r.invalid_reason || 'Invalid phone number'),
            ].join(','),
          );
        }
        if (batch.length < 1000) break;
      }

      return new NextResponse(lines.join('\r\n'), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="skipped-rows.csv"',
        },
      });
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

    const { allSkipped } = await reviewStagedUpload({
      db: supabase,
      accountId,
      upload,
      template,
      variables,
      excludeTagIds,
      mixedGroupIds,
      collectAllSkipped: true,
    });

    const lines = ['row,source,phone,variable,reason'];
    for (const s of allSkipped) {
      lines.push(
        [
          escapeCsvCell(s.row > 0 ? s.row : ''),
          escapeCsvCell(s.source),
          escapeCsvCell(s.phone),
          escapeCsvCell(s.variable),
          escapeCsvCell(s.reason),
        ].join(','),
      );
    }

    return new NextResponse(lines.join('\r\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="skipped-rows.csv"',
      },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
