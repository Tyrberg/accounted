import { beforeEach, describe, expect, it, vi } from 'vitest'

const tables: Record<string, { data: unknown; error: unknown }> = {}
const filters: Array<[string, string, unknown]> = []
const rpc = vi.fn()
function chain(table: string): unknown {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'then') {
        return (resolve: (value: unknown) => void) => resolve(tables[table] ?? { data: null, error: null })
      }
      return (...args: unknown[]) => {
        if (prop === 'eq') filters.push([table, args[0] as string, args[1]])
        return chain(table)
      }
    },
  })
}
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ from: (table: string) => chain(table), rpc: (...args: unknown[]) => rpc(...args) }),
}))

import {
  findDeliveredSeparateEmail,
  mayHaveDelivered,
  recordSeparateRecipientPlan,
} from '../separate-recipient-state'

function row(id: string, status: string, to: string[], cc: string[] = []) {
  return { id, status, to_addresses: to, cc_addresses: cc, bcc_addresses: [] }
}

describe('separate recipient state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    filters.length = 0
  })

  it('treats only a terminal failure as safe to send again', () => {
    expect(mayHaveDelivered({ status: 'failed' })).toBe(false)
    expect(mayHaveDelivered({ status: 'preparing' })).toBe(false)
    expect(mayHaveDelivered({ status: 'pending' })).toBe(true)
    expect(mayHaveDelivered({ status: 'sent' })).toBe(true)
    expect(mayHaveDelivered({ status: 'marked_sent' })).toBe(true)
  })

  it('finds an earlier captured or sent separate email, ignoring the caller\'s own reservation and shared emails', async () => {
    tables.invoice_deliveries = {
      data: [
        row('own', 'pending', ['tenant-b@example.com']),
        row('main', 'sent', ['tenant-a@example.com'], ['tenant-b@example.com']),
        row('old-failed', 'failed', ['tenant-b@example.com']),
      ],
      error: null,
    }
    const args = { companyId: 'c1', invoiceId: 'i1', address: 'Tenant-B@example.com', excludeDeliveryId: 'own' }
    expect(await findDeliveredSeparateEmail(args)).toBeNull()

    tables.invoice_deliveries = {
      data: [...(tables.invoice_deliveries.data as unknown[]), row('other', 'pending', ['tenant-b@example.com'])],
      error: null,
    }
    expect(await findDeliveredSeparateEmail(args)).toBe('pending')
    expect(filters).toEqual(expect.arrayContaining([
      ['invoice_deliveries', 'company_id', 'c1'],
      ['invoice_deliveries', 'invoice_id', 'i1'],
    ]))
  })

  it('throws when the history cannot be read so the caller fails closed', async () => {
    tables.invoice_deliveries = { data: null, error: { message: 'down' } }
    await expect(findDeliveredSeparateEmail({
      companyId: 'c1', invoiceId: 'i1', address: 'a@example.com', excludeDeliveryId: 'x',
    })).rejects.toThrow()
  })

  it('records the plan through the service RPC and surfaces its failure', async () => {
    rpc.mockResolvedValueOnce({ data: 2, error: null })
    await recordSeparateRecipientPlan({ companyId: 'c1', invoiceId: 'i1', userId: 'u1', addresses: ['a@x.se', 'b@x.se'] })
    expect(rpc).toHaveBeenCalledWith('record_invoice_separate_recipients', {
      p_company_id: 'c1',
      p_invoice_id: 'i1',
      p_actor_user_id: 'u1',
      p_addresses: ['a@x.se', 'b@x.se'],
    })

    rpc.mockResolvedValueOnce({ data: null, error: { message: 'denied' } })
    await expect(recordSeparateRecipientPlan({ companyId: 'c1', invoiceId: 'i1', userId: 'u1', addresses: ['a@x.se'] }))
      .rejects.toThrow('denied')
  })
})
