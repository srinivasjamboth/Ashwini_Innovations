import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown> & { id: string }

let rows: Row[] = []
let failNextInsertWith23505 = false
let raceRowOn23505: Row | null = null
const upsertCalls: unknown[] = []
const insertCalls: unknown[] = []
const updateCalls: Array<{ id: string; patch: Record<string, unknown> }> = []

function makeSupabaseMock() {
  function builder(table: string) {
    const filters: Array<{ op: 'eq' | 'is'; col: string; val: unknown }> = []
    let mode: 'select' | 'insert' | 'update' = 'select'
    let payload: Record<string, unknown> | null = null

    const matchRows = () => {
      if (table === 'profiles') {
        return [{ id: 'p-1', account_id: 'acct-1', account_role: 'admin' }]
      }
      if (table === 'accounts') {
        return [{ id: 'acct-1', name: 'Acme' }]
      }
      if (table === 'whatsapp_config') {
        return [
          {
            id: 'cfg-1',
            account_id: 'acct-1',
            phone_number_id: 'PNID-1',
            waba_id: 'WABA-1',
            access_token: 'enc-token',
          },
        ]
      }
      if (table !== 'message_templates') return []
      return rows.filter((row) =>
        filters.every((f) =>
          f.op === 'is' ? (row[f.col] ?? null) === f.val : row[f.col] === f.val,
        ),
      )
    }

    const execute = async () => {
      if (table === 'message_templates' && mode === 'insert' && payload) {
        insertCalls.push(payload)
        if (failNextInsertWith23505) {
          failNextInsertWith23505 = false
          if (raceRowOn23505) {
            rows.push(raceRowOn23505)
            raceRowOn23505 = null
          }
          return {
            data: null,
            error: { code: '23505', message: 'duplicate key value violates unique constraint' },
          }
        }
        const created: Row = { id: `tmpl-${rows.length + 1}`, ...payload }
        rows.push(created)
        return { data: created, error: null }
      }
      if (table === 'message_templates' && mode === 'update' && payload) {
        const matched = matchRows()
        if (matched.length === 0) {
          return { data: null, error: { message: 'No row updated' } }
        }
        const target = matched[0] as Row
        Object.assign(target, payload)
        updateCalls.push({ id: target.id, patch: payload })
        return { data: target, error: null }
      }
      const matched = matchRows()
      return { data: matched[0] ?? null, error: null }
    }

    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn((col: string, val: unknown) => {
      filters.push({ op: 'eq', col, val })
      return b
    })
    b.is = vi.fn((col: string, val: unknown) => {
      filters.push({ op: 'is', col, val })
      return b
    })
    b.insert = vi.fn((p: Record<string, unknown>) => {
      mode = 'insert'
      payload = p
      return b
    })
    b.update = vi.fn((p: Record<string, unknown>) => {
      mode = 'update'
      payload = p
      return b
    })
    b.upsert = vi.fn((p: unknown, opts: unknown) => {
      upsertCalls.push({ p, opts })
      return {
        select: () => ({
          single: async () => ({
            data: null,
            error: {
              code: '42P10',
              message:
                'there is no unique or exclusion constraint matching the ON CONFLICT specification',
            },
          }),
        }),
      }
    })
    b.single = vi.fn(() => execute())
    b.maybeSingle = vi.fn(() => execute())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => makeSupabaseMock()),
}))
vi.mock('@/lib/plans/entitlements', () => ({
  checkLimit: vi.fn(async () => ({ allowed: true })),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plain-token'),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: vi.fn(async () => ({ id: 'META-123', status: 'PENDING' })),
}))
vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: vi.fn(async () => {}),
}))
vi.mock('@/lib/whatsapp/carousel-card-handle', () => ({
  ensureCarouselCardHandles: vi.fn(async () => {}),
}))

import { POST } from './route'

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/whatsapp/templates/submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const VALID_PAYLOAD = {
  name: 'welcome_offer',
  category: 'Marketing',
  language: 'en_US',
  body_text: 'Hello, welcome!',
}

beforeEach(() => {
  rows = []
  failNextInsertWith23505 = false
  raceRowOn23505 = null
  upsertCalls.length = 0
  insertCalls.length = 0
  updateCalls.length = 0
  delete process.env.WHATSAPP_TEMPLATES_DRY_RUN
})

describe('POST /api/whatsapp/templates/submit', () => {
  it('inserts a new template without calling upsert against partial unique index', async () => {
    const res = await POST(makeRequest(VALID_PAYLOAD))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.template.waba_id).toBe('WABA-1')
    expect(body.template.meta_template_id).toBe('META-123')
    expect(body.template.status).toBe('PENDING')
    expect(upsertCalls).toHaveLength(0)
    expect(insertCalls).toHaveLength(1)
  })

  it('updates an existing row for the same (waba_id, name, language)', async () => {
    rows = [
      {
        id: 'existing-1',
        account_id: 'acct-1',
        waba_id: 'WABA-1',
        name: 'welcome_offer',
        language: 'en_US',
        status: 'DRAFT',
        meta_template_id: null,
        removed_at: null,
      },
    ]

    const res = await POST(makeRequest(VALID_PAYLOAD))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.template.id).toBe('existing-1')
    expect(body.template.meta_template_id).toBe('META-123')
    expect(body.template.status).toBe('PENDING')
    expect(upsertCalls).toHaveLength(0)
    expect(insertCalls).toHaveLength(0)
    expect(updateCalls).toHaveLength(1)
  })

  it('adopts a matching legacy (waba_id IS NULL) row with the same meta_template_id', async () => {
    rows = [
      {
        id: 'legacy-1',
        account_id: 'acct-1',
        waba_id: null,
        name: 'welcome_offer',
        language: 'en_US',
        status: 'PENDING',
        meta_template_id: 'META-123',
        removed_at: null,
      },
    ]

    const res = await POST(makeRequest(VALID_PAYLOAD))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.template.id).toBe('legacy-1')
    expect(body.template.waba_id).toBe('WABA-1')
    expect(updateCalls).toHaveLength(1)
  })

  it('recovers from a concurrent 23505 insert race by updating the winning row', async () => {
    failNextInsertWith23505 = true
    raceRowOn23505 = {
      id: 'stub-1',
      account_id: 'acct-1',
      waba_id: 'WABA-1',
      name: 'welcome_offer',
      language: 'en_US',
      status: 'PENDING',
      meta_template_id: 'META-123',
      removed_at: null,
    }

    const res = await POST(makeRequest(VALID_PAYLOAD))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.template.id).toBe('stub-1')
    expect(upsertCalls).toHaveLength(0)
    expect(insertCalls).toHaveLength(1)
    expect(updateCalls).toHaveLength(1)
  })
})
