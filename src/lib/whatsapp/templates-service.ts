import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';

/**
 * Shared server-side lookup for the currently connected WABA's APPROVED,
 * non-removed message templates. Used by the automation Template node API,
 * and follows the exact same scoping contract as the Templates page and
 * Broadcast template picker.
 */
export async function listApprovedTemplatesForWaba(
  supabase: SupabaseClient,
  accountId: string,
): Promise<{
  templates: MessageTemplate[];
  wabaId: string | null;
  connected: boolean;
  error: string | null;
}> {
  const { data: cfg } = await supabase
    .from('whatsapp_config')
    .select('waba_id')
    .eq('account_id', accountId)
    .maybeSingle();

  const wabaId = (cfg as { waba_id?: string | null } | null)?.waba_id ?? null;
  if (!wabaId) {
    return { templates: [], wabaId: null, connected: false, error: null };
  }

  const { data, error } = await supabase
    .from('message_templates')
    .select('*')
    .eq('account_id', accountId)
    .eq('waba_id', wabaId)
    .is('removed_at', null)
    .eq('status', 'APPROVED')
    .order('name');

  if (error) {
    return { templates: [], wabaId, connected: true, error: error.message };
  }

  return {
    templates: (data ?? []) as MessageTemplate[],
    wabaId,
    connected: true,
    error: null,
  };
}
