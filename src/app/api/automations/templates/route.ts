import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { listApprovedTemplatesForWaba } from '@/lib/whatsapp/templates-service';

/**
 *   GET /api/automations/templates
 *
 * Approved templates for the Automation builder's Template node dropdown.
 * Delegates to the shared `listApprovedTemplatesForWaba` server helper so
 * scoping matches the Templates page and Broadcast template picker.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const result = await listApprovedTemplatesForWaba(supabase, accountId);

    if (result.error) {
      return NextResponse.json({ error: result.error }, { status: 500 });
    }

    return NextResponse.json({
      templates: result.templates,
      waba_id: result.wabaId,
      connected: result.connected,
      ...(result.connected ? {} : { message: 'Connect your WhatsApp Business account first.' }),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
