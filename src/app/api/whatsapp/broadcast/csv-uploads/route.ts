import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  BROADCAST_CSV_MAX_BYTES,
  BROADCAST_CSV_MAX_ROWS,
  parseBroadcastCsvFull,
} from '@/lib/broadcast-csv-variables';
import {
  cleanupExpiredUploads,
  computeUploadStats,
} from '@/lib/whatsapp/broadcast-csv-staging';

export const maxDuration = 120;

const ROW_INSERT_BATCH = 500;
const INITIAL_PREVIEW_LIMIT = 25;

/**
 * POST /api/whatsapp/broadcast/csv-uploads
 *
 * Parses an uploaded CSV verbatim (every cell kept as exact text) and
 * stages it in `broadcast_csv_uploads` + `broadcast_csv_upload_rows`.
 * Never logs cell values. Tenant-scoped and rate-limited.
 *
 * Accepts either multipart/form-data (`file`, optional `replaceUploadId`,
 * optional `excludeTagIds`) or JSON (`csvText`, `fileName`, ...).
 */
export async function POST(request: Request) {
  let createdUploadId: string | null = null;
  let userSupabase: Awaited<ReturnType<typeof requireRole>>['supabase'] | null =
    null;

  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    userSupabase = supabase;

    const rl = checkRateLimit(
      `broadcast-csv-upload:${userId}`,
      RATE_LIMITS.broadcastCsvUpload,
    );
    if (!rl.success) return rateLimitResponse(rl);

    const contentType = request.headers.get('content-type') ?? '';
    let csvText = '';
    let fileName = 'audience.csv';
    let replaceUploadId: string | null = null;
    let excludeTagIds: string[] = [];

    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('file');
      if (!(file instanceof File)) {
        return NextResponse.json(
          { error: 'Please attach a CSV file.' },
          { status: 400 },
        );
      }
      if (file.size > BROADCAST_CSV_MAX_BYTES) {
        return NextResponse.json(
          {
            error: `CSV file exceeds the ${Math.round(BROADCAST_CSV_MAX_BYTES / (1024 * 1024))} MB limit.`,
          },
          { status: 400 },
        );
      }
      fileName = file.name || 'audience.csv';
      csvText = await file.text();
      const replaceRaw = form.get('replaceUploadId');
      if (typeof replaceRaw === 'string' && replaceRaw.trim()) {
        replaceUploadId = replaceRaw.trim();
      }
      const excludeRaw = form.get('excludeTagIds');
      if (typeof excludeRaw === 'string' && excludeRaw.trim()) {
        try {
          const parsed = JSON.parse(excludeRaw);
          if (Array.isArray(parsed)) {
            excludeTagIds = parsed.filter((id): id is string => typeof id === 'string');
          }
        } catch {
          excludeTagIds = [];
        }
      }
    } else {
      const body = await request.json().catch(() => null);
      if (!body || typeof body.csvText !== 'string') {
        return NextResponse.json(
          { error: 'CSV content is required.' },
          { status: 400 },
        );
      }
      if (Buffer.byteLength(body.csvText, 'utf8') > BROADCAST_CSV_MAX_BYTES) {
        return NextResponse.json(
          {
            error: `CSV file exceeds the ${Math.round(BROADCAST_CSV_MAX_BYTES / (1024 * 1024))} MB limit.`,
          },
          { status: 400 },
        );
      }
      csvText = body.csvText;
      fileName =
        typeof body.fileName === 'string' && body.fileName.trim()
          ? body.fileName.trim()
          : 'audience.csv';
      replaceUploadId =
        typeof body.replaceUploadId === 'string' && body.replaceUploadId.trim()
          ? body.replaceUploadId.trim()
          : null;
      excludeTagIds = Array.isArray(body.excludeTagIds)
        ? body.excludeTagIds.filter((id: unknown): id is string => typeof id === 'string')
        : [];
    }

    const parsed = parseBroadcastCsvFull(csvText, {
      maxRows: BROADCAST_CSV_MAX_ROWS,
    });

    if (!parsed.ok) {
      return NextResponse.json(
        { error: parsed.message, code: parsed.error },
        { status: 400 },
      );
    }

    if (parsed.validRows === 0) {
      return NextResponse.json(
        {
          error:
            'No rows contain a valid international phone number (leading + or CountryCode column).',
          code: 'no_valid_rows',
          invalidRows: parsed.invalidRows,
        },
        { status: 400 },
      );
    }

    // Opportunistic 7-day cleanup of abandoned uploads
    await cleanupExpiredUploads(supabase);

    const { data: upload, error: uploadErr } = await supabase
      .from('broadcast_csv_uploads')
      .insert({
        account_id: accountId,
        created_by: userId,
        file_name: fileName.slice(0, 255),
        headers: parsed.headers,
        header_warnings: parsed.headerWarnings,
        row_count: parsed.totalRows,
        valid_row_count: parsed.validRows,
        unique_number_count: parsed.uniqueNumbers,
        repeated_row_count: parsed.repeatedRows,
        invalid_row_count: parsed.invalidRows,
      })
      .select('id, file_name, headers, header_warnings, row_count, valid_row_count, unique_number_count, repeated_row_count, invalid_row_count, expires_at, created_at')
      .single();

    if (uploadErr || !upload) {
      return NextResponse.json(
        { error: `Failed to stage CSV upload: ${uploadErr?.message ?? 'unknown error'}` },
        { status: 500 },
      );
    }
    createdUploadId = upload.id as string;

    // Insert rows verbatim in chunks of 500.
    for (let i = 0; i < parsed.rows.length; i += ROW_INSERT_BATCH) {
      const batch = parsed.rows.slice(i, i + ROW_INSERT_BATCH).map((row) => ({
        upload_id: createdUploadId,
        account_id: accountId,
        row_number: row.rowNumber,
        phone_raw: row.phoneRaw,
        phone_normalized: row.phoneNormalized,
        is_valid: row.isValid,
        invalid_reason: row.invalidReason,
        cells: row.cells,
      }));
      const { error: rowErr } = await supabase
        .from('broadcast_csv_upload_rows')
        .insert(batch);
      if (rowErr) {
        await supabase
          .from('broadcast_csv_uploads')
          .delete()
          .eq('id', createdUploadId);
        createdUploadId = null;
        return NextResponse.json(
          { error: `Failed to store CSV rows: ${rowErr.message}` },
          { status: 500 },
        );
      }
    }

    // Replace previous staged upload only after the new upload succeeded.
    if (replaceUploadId && replaceUploadId !== createdUploadId) {
      await supabase
        .from('broadcast_csv_uploads')
        .delete()
        .eq('id', replaceUploadId)
        .eq('account_id', accountId)
        .is('broadcast_id', null);
    }

    const stats = await computeUploadStats(
      supabase,
      createdUploadId,
      accountId,
      excludeTagIds,
    );

    const previewRows = parsed.rows
      .filter((r) => r.isValid)
      .slice(0, INITIAL_PREVIEW_LIMIT)
      .map((r) => ({
        rowNumber: r.rowNumber,
        phone: r.phoneRaw,
        phoneNormalized: r.phoneNormalized,
        cells: r.cells,
      }));

    // Don't drop createdUploadId into rollback now that staging succeeded.
    const uploadId = createdUploadId;
    createdUploadId = null;

    return NextResponse.json(
      {
        uploadId,
        fileName: upload.file_name,
        headers: parsed.headers,
        headerWarnings: parsed.headerWarnings,
        expiresAt: upload.expires_at,
        stats,
        previewRows,
      },
      { status: 201 },
    );
  } catch (error) {
    if (createdUploadId && userSupabase) {
      await userSupabase
        .from('broadcast_csv_uploads')
        .delete()
        .eq('id', createdUploadId);
    }
    return toErrorResponse(error);
  }
}
