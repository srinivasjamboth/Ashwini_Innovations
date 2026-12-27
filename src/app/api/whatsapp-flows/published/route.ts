import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { firstScreenIdOf } from '@/lib/whatsapp/flow-json';
import { readAccountWabaId } from '@/lib/whatsapp/flows-service';
import type { PublishedFlowOption, WhatsAppFlowStatus } from '@/types';

/**
 *   GET /api/whatsapp-flows/published
 *
 * Lightweight published-only list for the Template Builder's Form button
 * and the Automation builder's WhatsApp Form node. Scoped strictly to the
 * currently connected WABA determined server-side.
 */

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const wabaId = await readAccountWabaId(supabase, accountId);

    if (!wabaId) {
      return NextResponse.json({
        flows: [] as PublishedFlowOption[],
        waba_id: null,
        connected: false,
        message: 'Connect your WhatsApp Business account first.',
      });
    }

    const { data, error } = await supabase
      .from('whatsapp_flows')
      .select('id, name, meta_flow_id, status, flow_json')
      .eq('account_id', accountId)
      .eq('waba_id', wabaId)
      .is('removed_at', null)
      .eq('status', 'published')
      .not('meta_flow_id', 'is', null)
      .order('created_at', { ascending: false });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const flows: PublishedFlowOption[] = (data ?? []).map((row) => ({
      id: row.id as string,
      name: row.name as string,
      meta_flow_id: row.meta_flow_id as string,
      status: (row.status as WhatsAppFlowStatus | undefined) ?? 'published',
      first_screen: firstScreenIdOf(
        (row.flow_json as { screens?: unknown } | null)?.screens,
      ),
    }));

    return NextResponse.json({
      flows,
      waba_id: wabaId,
      connected: true,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
