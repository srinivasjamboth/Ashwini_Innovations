import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  computeUploadStats,
  getStagedUpload,
} from '@/lib/whatsapp/broadcast-csv-staging';

/**
 * GET /api/whatsapp/broadcast/csv-uploads/[uploadId]
 *
 * Returns staged upload metadata, DB-computed stats, and a paged slice
 * of valid rows for "Previewing as" (keeps 50k-row uploads instant).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  try {
    const { uploadId } = await params;
    const { supabase, accountId, userId } = await requireRole('viewer');

    const rl = checkRateLimit(
      `broadcast-csv-read:${userId}`,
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

    const url = new URL(request.url);
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset') ?? 0) || 0));
    const limit = Math.min(
      100,
      Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 1) || 1)),
    );
    const excludeTagIdsRaw = url.searchParams.get('excludeTagIds') ?? '';
    const excludeTagIds = excludeTagIdsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const includeStats = url.searchParams.get('stats') !== '0';
    const validOnly = url.searchParams.get('validOnly') !== '0';

    let rowsQuery = supabase
      .from('broadcast_csv_upload_rows')
      .select('row_number, phone_raw, phone_normalized, is_valid, invalid_reason, cells')
      .eq('upload_id', uploadId)
      .eq('account_id', accountId)
      .order('row_number', { ascending: true })
      .range(offset, offset + limit - 1);

    if (validOnly) {
      rowsQuery = rowsQuery.eq('is_valid', true);
    }

    const [stats, rowsRes] = await Promise.all([
      includeStats
        ? computeUploadStats(supabase, uploadId, accountId, excludeTagIds)
        : Promise.resolve(null),
      rowsQuery,
    ]);

    if (rowsRes.error) {
      return NextResponse.json(
        { error: `Failed to fetch preview rows: ${rowsRes.error.message}` },
        { status: 500 },
      );
    }

    return NextResponse.json({
      uploadId: upload.id,
      fileName: upload.file_name,
      headers: upload.headers,
      headerWarnings: upload.header_warnings,
      rowCount: upload.row_count,
      validRowCount: upload.valid_row_count,
      expiresAt: upload.expires_at,
      ...(stats ? { stats } : {}),
      offset,
      limit,
      previewRows: (rowsRes.data ?? []).map((r) => ({
        rowNumber: r.row_number,
        phone: r.phone_raw,
        phoneNormalized: r.phone_normalized,
        isValid: r.is_valid,
        invalidReason: r.invalid_reason,
        cells: (r.cells ?? {}) as Record<string, string>,
      })),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * DELETE /api/whatsapp/broadcast/csv-uploads/[uploadId]
 *
 * Removes an unattached staged CSV upload (and cascades its rows).
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  try {
    const { uploadId } = await params;
    const { supabase, accountId, userId } = await requireRole('agent');

    const rl = checkRateLimit(
      `broadcast-csv-delete:${userId}`,
      RATE_LIMITS.broadcastCsvMapping,
    );
    if (!rl.success) return rateLimitResponse(rl);

    const { error } = await supabase
      .from('broadcast_csv_uploads')
      .delete()
      .eq('id', uploadId)
      .eq('account_id', accountId)
      .is('broadcast_id', null);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
