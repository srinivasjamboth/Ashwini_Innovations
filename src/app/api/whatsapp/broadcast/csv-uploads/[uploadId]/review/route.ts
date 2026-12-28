import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { checkLimit } from '@/lib/plans/entitlements';
import type { VariableMapping } from '@/lib/broadcast-csv-variables';
import {
  getStagedUpload,
  loadApprovedWabaTemplate,
  reviewStagedUpload,
} from '@/lib/whatsapp/broadcast-csv-staging';

export const maxDuration = 120;

/**
 * POST /api/whatsapp/broadcast/csv-uploads/[uploadId]/review
 *
 * Server-side validation of mapped CSV column keys and DB-computed
 * ready / skipped review counts (supports mixed CSV + group audiences).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  try {
    const { uploadId } = await params;
    const { supabase, accountId, userId } = await requireRole('agent');

    const rl = checkRateLimit(
      `broadcast-csv-review:${userId}`,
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

    const variables =
      body.variables && typeof body.variables === 'object'
        ? (body.variables as Record<string, VariableMapping | undefined>)
        : {};
    const excludeTagIds = Array.isArray(body.excludeTagIds)
      ? body.excludeTagIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const mixedGroupIds = Array.isArray(body.mixedGroupIds)
      ? body.mixedGroupIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];

    const { summary } = await reviewStagedUpload({
      db: supabase,
      accountId,
      upload,
      template,
      variables,
      excludeTagIds,
      mixedGroupIds,
      collectAllSkipped: false,
    });

    // Whole-batch plan pre-check (contacts = new unique numbers only;
    // bulk_messages = ready recipients).
    let planBlock: { resource: 'contacts' | 'bulk_messages'; needed: number; remaining: number } | null =
      null;
    if (summary.stats.newContacts > 0) {
      const cLimit = await checkLimit(accountId, 'contacts', summary.stats.newContacts);
      if (!cLimit.allowed) {
        planBlock = {
          resource: 'contacts',
          needed: summary.stats.newContacts,
          remaining: cLimit.remaining ?? 0,
        };
      }
    }
    if (!planBlock && summary.readyCount > 0) {
      const bLimit = await checkLimit(accountId, 'bulk_messages', summary.readyCount);
      if (!bLimit.allowed) {
        planBlock = {
          resource: 'bulk_messages',
          needed: summary.readyCount,
          remaining: bLimit.remaining ?? 0,
        };
      }
    }

    return NextResponse.json({
      ...summary,
      planBlock,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
