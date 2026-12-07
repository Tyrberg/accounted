/**
 * Tests for POST /api/v1/companies/{companyId}/journal-entries/{id}/locked-period-attachments
 *
 * The DB contract (period stays locked, entry unchanged, sha256 duplicate,
 * audit trail) is pinned by tests/pg/attach-document-locked-period.pg.test.ts.
 * These tests cover the route: auth, scope, validation, tenant pre-check,
 * server-side hashing of the stored bytes, RPC error mapping and the
 * created (201) vs already-linked split: 200 with created=false by default,
 * 409 already_linked with on_duplicate=reject.
 */
import { createHash } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { POST } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENTRY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OBJECT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const OBJECT_VERSION = 'stored-version-1'
const DOC_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const API_KEY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const URL = `https://x.test/api/v1/companies/${COMPANY_ID}/journal-entries/${ENTRY_ID}/locked-period-attachments`
const STORAGE_PATH = `documents/${COMPANY_ID}/user-1/1700000000000_kvitto.pdf`
const PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n% test fixture\n')
const PDF_SHA = createHash('sha256').update(PDF_BYTES).digest('hex')

type MockResult = { data?: unknown; error?: unknown }

function makeSupabase(opts: {
  entry?: MockResult
  info?: MockResult
  download?: MockResult
  rpc?: MockResult
} = {}) {
  const tables: Record<string, MockResult> = {
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    journal_entries: opts.entry ?? { data: { id: ENTRY_ID }, error: null },
    idempotency_keys: { data: null, error: null },
  }
  const buildChain = (table: string): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => resolve(tables[table] ?? { data: null, error: null })
          }
          return () => buildChain(table)
        },
      },
    )
  const info = vi.fn().mockResolvedValue(opts.info ?? { data: { id: OBJECT_ID, version: OBJECT_VERSION }, error: null })
  const download = vi.fn().mockResolvedValue(
    opts.download ?? { data: new Blob([PDF_BYTES]), error: null },
  )
  const rpc = vi.fn().mockResolvedValue(
    opts.rpc ?? {
      data: {
        created: true,
        document_id: DOC_ID,
        journal_entry_id: ENTRY_ID,
        file_name: 'kvitto.pdf',
        storage_path: STORAGE_PATH,
        sha256_hash: PDF_SHA,
        created_at: '2026-11-16T10:00:00+00:00',
      },
      error: null,
    },
  )
  const supabase = {
    from: vi.fn((table: string) => buildChain(table)),
    storage: { from: vi.fn(() => ({ info, download })) },
    rpc,
  }
  return { supabase, info, download, rpc }
}

function makeRequest(body: unknown, opts: { idempotencyKey?: string | null; dryRun?: boolean } = {}): Request {
  const headers: Record<string, string> = {
    Authorization: 'Bearer test-fixture-not-a-real-key',
    'Content-Type': 'application/json',
  }
  if (opts.idempotencyKey !== null) {
    headers['Idempotency-Key'] = opts.idempotencyKey ?? 'idem1234-aaaa-4abc-8def-1234567890ab'
  }
  const url = opts.dryRun ? `${URL}?dry_run=true` : URL
  return new Request(url, { method: 'POST', headers, body: JSON.stringify(body) })
}

function routeParams(id: string = ENTRY_ID) {
  return { params: Promise.resolve({ companyId: COMPANY_ID, id }) }
}

const VALID_BODY = { storage_path: STORAGE_PATH, reason: 'Underlag till stängt år' }

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: API_KEY_ID,
    apiKeyName: 'backoffice',
    scopes: ['documents:write'],
    mode: 'live',
  })
})

describe('POST /api/v1/.../journal-entries/{id}/locked-period-attachments', () => {
  it('returns 401 without a valid bearer token', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeSupabase().supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(401)
  })

  it('returns 403 for a key without documents:write', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      apiKeyId: API_KEY_ID,
      scopes: ['documents:read'],
      mode: 'live',
    })
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(403)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('requires an Idempotency-Key (400)', async () => {
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY, { idempotencyKey: null }), routeParams())
    expect(res.status).toBe(400)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('rejects a missing reason with 400 VALIDATION_ERROR', async () => {
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest({ storage_path: STORAGE_PATH }), routeParams())
    expect(res.status).toBe(400)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('rejects a storage path outside the company prefix with 400', async () => {
    const { supabase, download, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(
      makeRequest({ ...VALID_BODY, storage_path: 'documents/other-company/x.pdf' }),
      routeParams(),
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatchObject({
      code: 'VALIDATION_ERROR', details: { field: 'storage_path' },
    })
    expect(download).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('returns 404 when the verifikat is not in the company', async () => {
    const { supabase, rpc } = makeSupabase({ entry: { data: null, error: null } })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(404)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('returns 404 when the storage object does not exist', async () => {
    const { supabase, rpc } = makeSupabase({ download: { data: null, error: { message: 'Object not found' } } })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(404)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('captures storage identity before downloading and bypasses cached bytes', async () => {
    const { supabase, info, download, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    expect((await POST(makeRequest(VALID_BODY), routeParams())).status).toBe(201)
    expect(info).toHaveBeenCalledWith(STORAGE_PATH)
    expect(info.mock.invocationCallOrder[0]).toBeLessThan(download.mock.invocationCallOrder[0])
    expect(download).toHaveBeenCalledWith(STORAGE_PATH, { cacheNonce: OBJECT_VERSION }, { cache: 'no-store' })
    expect(rpc).toHaveBeenCalledWith('attach_document_to_locked_period_entry', expect.objectContaining({
      p_storage_object_id: OBJECT_ID, p_storage_object_version: OBJECT_VERSION,
    }))
  })

  it.each([
    { data: null, error: { message: 'Object not found' }, status: 404 },
    { data: { id: OBJECT_ID }, error: null, status: 409 },
    { data: { version: OBJECT_VERSION }, error: null, status: 409 },
  ])('fails closed before download when identity/version is unavailable ($status)', async ({ status, ...info }) => {
    const { supabase, download, rpc } = makeSupabase({ info })
    mockServiceClient.mockReturnValue(supabase)
    expect((await POST(makeRequest(VALID_BODY), routeParams())).status).toBe(status)
    expect(download).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('returns an explicit retry conflict when the downloaded object was replaced', async () => {
    const { supabase } = makeSupabase({ rpc: {
      data: null, error: { message: 'LOCKED_ATTACH_SOURCE_CHANGED: storage object identity or version changed' },
    } })
    mockServiceClient.mockReturnValue(supabase)
    const response = await POST(makeRequest(VALID_BODY), routeParams())
    expect(response.status).toBe(409)
    expect((await response.json()).error).toMatchObject({
      code: 'CONFLICT', details: { reason: 'storage_object_changed' },
    })
  })

  it('rejects an oversized object before allocating its array buffer or RPC payload', async () => {
    const arrayBuffer = vi.fn()
    const { supabase, rpc } = makeSupabase({
      download: { data: { size: 10 * 1024 * 1024 + 1, arrayBuffer }, error: null },
    })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(400)
    expect((await res.json()).error.details).toMatchObject({ reason: 'file_too_large', max_bytes: 10485760 })
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('rejects stored bytes that are not an allowed document type', async () => {
    const { supabase, rpc } = makeSupabase({
      download: { data: new Blob([new TextEncoder().encode('just some text')]), error: null },
    })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(400)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('hashes the stored bytes server-side and returns 201 on a new link', async () => {
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.data).toMatchObject({ created: true, document_id: DOC_ID, sha256_hash: PDF_SHA })

    expect(rpc).toHaveBeenCalledWith('attach_document_to_locked_period_entry', {
      p_reject_duplicate: false,
      p_company_id: COMPANY_ID,
      p_journal_entry_id: ENTRY_ID,
      p_storage_path: STORAGE_PATH,
      p_storage_bucket: 'documents',
      p_storage_object_id: OBJECT_ID,
      p_storage_object_version: OBJECT_VERSION,
      p_content_base64: Buffer.from(PDF_BYTES).toString('base64'),
      p_file_name: 'kvitto.pdf',
      p_file_size_bytes: PDF_BYTES.byteLength,
      p_mime_type: 'application/pdf',
      p_sha256_hash: PDF_SHA,
      p_reason: 'Underlag till stängt år',
      p_actor_user_id: 'user-1',
      p_api_key_id: API_KEY_ID,
      p_api_key_name: 'backoffice',
    })
  })

  it('rejects already-linked bytes with a clear 409 without a silent success', async () => {
    const { supabase, rpc } = makeSupabase({
      rpc: { data: null, error: { message: 'LOCKED_ATTACH_ALREADY_LINKED: sha256 already linked' } },
    })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest({ ...VALID_BODY, on_duplicate: 'reject' }), routeParams())
    expect(rpc).toHaveBeenCalledWith('attach_document_to_locked_period_entry', expect.objectContaining({ p_reject_duplicate: true }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({ code: 'CONFLICT', details: { reason: 'already_linked' } })
  })

  it('returns 200 with created=false when the same bytes are already linked', async () => {
    const existing = {
      created: false, document_id: DOC_ID, journal_entry_id: ENTRY_ID,
      file_name: 'kvitto.pdf', storage_path: STORAGE_PATH,
      sha256_hash: PDF_SHA, created_at: '2026-11-16T10:00:00+00:00',
    }
    const { supabase, rpc } = makeSupabase({ rpc: { data: existing, error: null } })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual(existing)
    expect(rpc).toHaveBeenCalledWith('attach_document_to_locked_period_entry', expect.objectContaining({ p_reject_duplicate: false }))
  })

  it('passes the explicit bucket and downloaded bytes to the extended RPC', async () => {
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest({ ...VALID_BODY, storage_bucket: 'documents' }), routeParams())
    expect(res.status).toBe(201)
    expect(rpc).toHaveBeenCalledWith('attach_document_to_locked_period_entry', expect.objectContaining({
      p_storage_bucket: 'documents', p_content_base64: Buffer.from(PDF_BYTES).toString('base64'),
    }))
    expect(supabase.storage.from).toHaveBeenCalledWith('documents')
  })

  it('rejects another bucket before downloading or writing', async () => {
    const { supabase, download, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest({ ...VALID_BODY, storage_bucket: 'receipts' }), routeParams())
    expect(res.status).toBe(400)
    expect(download).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('maps an open period to 409 CONFLICT (use the ordinary link path)', async () => {
    const { supabase } = makeSupabase({
      rpc: {
        data: null,
        error: { message: 'LOCKED_ATTACH_PERIOD_OPEN: the fiscal period is open; use the ordinary document link' },
      },
    })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(409)
  })

  it.each([
    ['LOCKED_ATTACH_SOURCE_CHANGED: storage object identity or version changed', 409, 'CONFLICT'],
    ['LOCKED_ATTACH_INVALID: sha256 must be 64 hex characters', 400, 'VALIDATION_ERROR'],
    ['LOCKED_ATTACH_FORBIDDEN: actor lacks write access', 403, 'FORBIDDEN'],
    ['LOCKED_ATTACH_COMPANY_MISMATCH: storage object belongs to another company', 403, 'FORBIDDEN'],
    ['LOCKED_ATTACH_NOT_FOUND: journal entry not found', 404, 'NOT_FOUND'],
    ['LOCKED_ATTACH_NOT_POSTED: journal entry is a draft', 409, 'CONFLICT'],
    ['LOCKED_ATTACH_SOURCE_NOT_FOUND: storage object not found', 404, 'NOT_FOUND'],
  ])('maps RPC error "%s" to %i %s', async (message, status, code) => {
    const { supabase } = makeSupabase({ rpc: { data: null, error: { message } } })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(status)
    const json = await res.json()
    expect(json.error.code).toBe(code)
  })

  it('reports conflicting document ownership with a distinct company mismatch reason', async () => {
    const { supabase } = makeSupabase({ rpc: {
      data: null,
      error: { message: 'LOCKED_ATTACH_COMPANY_MISMATCH: storage object belongs to another company' },
    } })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatchObject({
      code: 'FORBIDDEN', details: { reason: 'storage_company_mismatch' },
    })
  })

  it('maps an unknown RPC error to 500 INTERNAL_ERROR', async () => {
    const { supabase } = makeSupabase({ rpc: { data: null, error: { message: 'connection reset' } } })
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams())
    expect(res.status).toBe(500)
    const json = await res.json()
    expect(json.error.code).toBe('INTERNAL_ERROR')
  })

  it('rejects a non-UUID verifikat id with 400 before any lookup', async () => {
    const { supabase, download, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY), routeParams('not-a-uuid'))
    expect(res.status).toBe(400)
    expect(download).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('rejects a storage path that escapes the company prefix with ..', async () => {
    const { supabase, download, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(
      makeRequest({ ...VALID_BODY, storage_path: `documents/${COMPANY_ID}/../other/x.pdf` }),
      routeParams(),
    )
    expect(res.status).toBe(400)
    expect(download).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('accepts an uploaded file name with consecutive dots', async () => {
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(
      makeRequest({
        ...VALID_BODY,
        storage_path: VALID_BODY.storage_path.replace(/[^/]+$/, '1700000000000_receipt..pdf'),
      }),
      routeParams(),
    )
    expect(res.status).not.toBe(400)
    expect(rpc).toHaveBeenCalled()
  })

  it('does not call the RPC on a dry run', async () => {
    const { supabase, rpc } = makeSupabase()
    mockServiceClient.mockReturnValue(supabase)
    const res = await POST(makeRequest(VALID_BODY, { dryRun: true }), routeParams())
    expect(res.status).toBe(200)
    expect(rpc).not.toHaveBeenCalled()
  })
})
