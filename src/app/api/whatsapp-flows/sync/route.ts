import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import {
  WhatsAppNotConfiguredError,
  syncWhatsAppFlows,
} from '@/lib/whatsapp/flows-service';

/**
 * POST /api/whatsapp-flows/sync  (admin+)
 *
 * Syncs ALL WhatsApp Flows (Forms) for the currently connected WABA from
 * Meta Graph API, adopting matching legacy rows and soft-removing rows
 * that Meta no longer returns only after a complete, successful listing.
 */
export async function POST() {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`wa-flows-sync:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const result = await syncWhatsAppFlows({ supabase, accountId, userId });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof WhatsAppNotConfiguredError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof Error) {
      console.error('Error syncing WhatsApp Flows:', error);
      return NextResponse.json({ error: error.message }, { status: 502 });
    }
    return toErrorResponse(error);
  }
}
