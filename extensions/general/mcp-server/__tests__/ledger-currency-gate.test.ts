/**
 * Tests for the Swedish-law module gate in the MCP dispatcher.
 *
 * The paid external-service tools (send_invoice → email_send, the two
 * Skatteverket submissions → skatteverket) must be blocked server-side when the
 * company isn't entitled: BEFORE tool.execute() runs, so no pending op is
 * staged. The gate sits right after the API-key scope check and mirrors its
 * shape, so the test key holds the required SCOPE but the company may lack the
 * CAPABILITY. Self-hosted short-circuits hasCapability to all-on (covered in
 * lib/entitlements/__tests__/has-capability.test.ts), so here we drive the
 * gate directly via a mocked hasCapability.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  // A minimal chainable Supabase stub: only reached if the gate lets a call
  // through to execute(); resolves everything to null so execute fails with a
  // plain execution error (never capability_blocked).
  const chain: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve({ data: null, error: null })
        }
        return () => chain
      },
    },
  )
  const membershipChain: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve({
              data: {
                company_id: '11111111-1111-4111-8111-111111111111',
                role: 'owner',
              },
              error: null,
            })
        }
        return () => membershipChain
      },
    }
  )
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      // Holds the SCOPES for every paid tool under test (send_invoice →
      // invoices:write, agi_submit → skatteverket:write, document uploads →
      // transactions:write) so the scope gate passes and the CAPABILITY gate is
      // what we exercise.
      scopes: ['invoices:write', 'skatteverket:write', 'reports:read', 'transactions:write'],
      apiKeyId: 'key-1',
      apiKeyName: 'Test Key',
    }),
    createServiceClientNoCookies: vi.fn(() => ({
      from: (table: string) => (table === 'company_members' ? membershipChain : chain),
      rpc: () => chain,
    })),
  }
})

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, hasCapability: vi.fn() }
})

vi.mock('@/lib/currency/ledger-currency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/ledger-currency')>()),
  getLedgerCurrency: vi.fn(),
}))

import { handleMcpRequest } from '../server'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { getLedgerCurrency } from '@/lib/currency/ledger-currency'

function mcpToolCall(name: string, args: Record<string, unknown> = {}): Request {
  return new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
}

async function parsedToolResult(response: Response): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const json = await response.json()
  const result = json.result as { isError?: boolean; content: { text: string }[] }
  return { isError: result.isError === true, payload: JSON.parse(result.content[0].text) }
}

describe('MCP Swedish-law module gate on a non-SEK ledger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(hasCapability).mockResolvedValue(true)
  })

  it('refuses a Swedish-law tool for a USD company before execute()', async () => {
    vi.mocked(getLedgerCurrency).mockResolvedValue('USD')
    const { isError, payload } = await parsedToolResult(await handleMcpRequest(mcpToolCall('gnubok_send_invoice', { invoice_id: 'inv-1' })))
    expect(isError).toBe(true)
    expect((payload.error as Record<string, unknown>).code).toBe('MODULE_UNSUPPORTED_FOR_LEDGER_CURRENCY')
    expect(String((payload.error as Record<string, unknown>).message_en)).toContain('USD')
  })

  it('refuses when the ledger currency cannot be read, instead of passing as SEK', async () => {
    vi.mocked(getLedgerCurrency).mockRejectedValue(new Error('db down'))
    const { isError, payload } = await parsedToolResult(await handleMcpRequest(mcpToolCall('gnubok_get_vat_report', {})))
    expect(isError).toBe(true)
    expect((payload.error as Record<string, unknown>).code).toBe('MODULE_UNSUPPORTED_FOR_LEDGER_CURRENCY')
  })

  it('lets the same tool reach execute() for a SEK company (not refused by the gate)', async () => {
    vi.mocked(getLedgerCurrency).mockResolvedValue('SEK')
    const { payload } = await parsedToolResult(await handleMcpRequest(mcpToolCall('gnubok_send_invoice', { invoice_id: 'inv-1' })))
    expect((payload.error as Record<string, unknown> | undefined)?.code).not.toBe('MODULE_UNSUPPORTED_FOR_LEDGER_CURRENCY')
  })

  it('does not gate a ledger tool on a USD company (no currency read at all)', async () => {
    vi.mocked(getLedgerCurrency).mockResolvedValue('USD')
    await handleMcpRequest(mcpToolCall('gnubok_list_accounts', {}))
    expect(getLedgerCurrency).not.toHaveBeenCalled()
  })
})
