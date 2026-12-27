import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  listWabaFlows: vi.fn(),
  decrypt: vi.fn(() => 'plain-token'),
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  createFlow: vi.fn(),
  deleteFlow: vi.fn(),
  getFlowFields: vi.fn(),
  listWabaFlows: h.listWabaFlows,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: h.decrypt,
}));

import {
  deleteWhatsAppFlow,
  mapMetaStatus,
  syncWhatsAppFlows,
} from './flows-service';

type Row = Record<string, unknown> & { id: string };

function makeDb(initialFlows: Row[], wabaId = 'WABA-A') {
  const flows: Row[] = initialFlows.map((r) => ({ ...r }));
  let seq = 1;

  function makeChain(table: string) {
    const filters: Array<{ op: 'eq' | 'is' | 'in'; col: string; val: unknown }> = [];
    let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let patch: Record<string, unknown> | null = null;

    const match = () => {
      if (table === 'whatsapp_config') {
        return wabaId ? [{ account_id: 'acct-1', waba_id: wabaId, access_token: 'enc' }] : [];
      }
      if (table !== 'whatsapp_flows') return [];
      return flows.filter((row) =>
        filters.every((f) => {
          if (f.op === 'is') return (row[f.col] ?? null) === f.val;
          if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(row[f.col]);
          return row[f.col] === f.val;
        }),
      );
    };

    const exec = () => {
      if (table === 'whatsapp_flows' && mode === 'insert' && patch) {
        const created: Row = { id: `new-${seq++}`, ...patch };
        flows.push(created);
        return { data: created, error: null };
      }
      if (table === 'whatsapp_flows' && mode === 'update' && patch) {
        const targets = match();
        for (const t of targets) Object.assign(t, patch);
        return { data: targets, error: null };
      }
      if (table === 'whatsapp_flows' && mode === 'delete') {
        const targets = new Set((match() as Row[]).map((r) => r.id));
        for (let i = flows.length - 1; i >= 0; i--) {
          if (targets.has(flows[i].id)) flows.splice(i, 1);
        }
        return { data: null, error: null };
      }
      return { data: match(), error: null };
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters.push({ op: 'eq', col, val });
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push({ op: 'is', col, val });
        return chain;
      },
      in: (col: string, val: unknown) => {
        filters.push({ op: 'in', col, val });
        return chain;
      },
      insert: (p: Record<string, unknown>) => {
        mode = 'insert';
        patch = p;
        return chain;
      },
      update: (p: Record<string, unknown>) => {
        mode = 'update';
        patch = p;
        return chain;
      },
      delete: () => {
        mode = 'delete';
        return chain;
      },
      maybeSingle: async () => {
        const r = exec();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
      },
      single: async () => {
        const r = exec();
        return { data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error };
      },
      then: (resolve: (v: unknown) => unknown) => resolve(exec()),
    };
    return chain;
  }

  return {
    rows: flows,
    client: {
      from: (table: string) => makeChain(table),
    } as never,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('mapMetaStatus', () => {
  it('preserves Meta status values', () => {
    expect(mapMetaStatus('PUBLISHED')).toBe('published');
    expect(mapMetaStatus('DRAFT')).toBe('draft');
    expect(mapMetaStatus('DEPRECATED')).toBe('deprecated');
    expect(mapMetaStatus('BLOCKED')).toBe('blocked');
    expect(mapMetaStatus('THROTTLED')).toBe('throttled');
  });
});

describe('syncWhatsAppFlows', () => {
  it('adopts matching legacy rows, imports Meta-only rows, hides non-matching legacy rows, and soft-removes missing ones', async () => {
    const db = makeDb([
      { id: 'legacy-match', account_id: 'acct-1', waba_id: null, meta_flow_id: 'MF-1', name: 'Old Name', status: 'draft', removed_at: null },
      { id: 'legacy-other', account_id: 'acct-1', waba_id: null, meta_flow_id: 'MF-OLD', name: 'Old WABA Form', status: 'published', removed_at: null },
      { id: 'removed-one', account_id: 'acct-1', waba_id: 'WABA-A', meta_flow_id: 'MF-GONE', name: 'Gone', status: 'published', removed_at: null },
    ]);

    h.listWabaFlows.mockResolvedValueOnce({
      truncated: false,
      flows: [
        { id: 'MF-1', name: 'Lead Form', status: 'PUBLISHED' },
        { id: 'MF-2', name: 'Meta Only Form', status: 'DEPRECATED' },
      ],
    });

    const result = await syncWhatsAppFlows({
      supabase: db.client,
      accountId: 'acct-1',
      userId: 'user-1',
    });

    expect(result.success).toBe(true);
    expect(result.adopted).toBe(1);
    expect(result.inserted).toBe(1);
    expect(result.removed).toBe(1);
    expect(result.legacy).toBe(1);

    const adoptedRow = db.rows.find((r) => r.id === 'legacy-match');
    expect(adoptedRow?.waba_id).toBe('WABA-A');
    expect(adoptedRow?.name).toBe('Lead Form');
    expect(adoptedRow?.status).toBe('published');

    const otherLegacy = db.rows.find((r) => r.id === 'legacy-other');
    expect(otherLegacy?.waba_id).toBeNull();

    const removedRow = db.rows.find((r) => r.id === 'removed-one');
    expect(removedRow?.removed_at).toBeTruthy();

    const metaOnly = db.rows.find((r) => r.meta_flow_id === 'MF-2');
    expect(metaOnly?.status).toBe('deprecated');
    expect(metaOnly?.flow_json).toBeNull();
  });

  it('does not soft-remove any row when listing is truncated', async () => {
    const db = makeDb([
      { id: 'existing-a', account_id: 'acct-1', waba_id: 'WABA-A', meta_flow_id: 'MF-9', name: 'Keep Me', status: 'published', removed_at: null },
    ]);

    h.listWabaFlows.mockResolvedValueOnce({
      truncated: true,
      flows: [{ id: 'MF-1', name: 'Page 1', status: 'PUBLISHED' }],
    });

    const result = await syncWhatsAppFlows({
      supabase: db.client,
      accountId: 'acct-1',
      userId: 'user-1',
    });

    expect(result.truncated).toBe(true);
    expect(result.removed).toBe(0);
    expect(db.rows.find((r) => r.id === 'existing-a')?.removed_at).toBeNull();
  });
});

describe('deleteWhatsAppFlow', () => {
  it('refuses to delete a form belonging to another WABA', async () => {
    const db = makeDb(
      [{ id: 'flow-b', account_id: 'acct-1', waba_id: 'WABA-B', meta_flow_id: 'MF-B', status: 'published', removed_at: null }],
      'WABA-A',
    );

    await expect(
      deleteWhatsAppFlow(db.client, 'acct-1', 'flow-b'),
    ).rejects.toThrow('Form not found.');
    expect(db.rows).toHaveLength(1);
  });
});
