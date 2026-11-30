import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { backfillMissingTaxDeadlines, generateNewYearDeadlines, generateTaxDeadlinesForUser } from '../deadline-generator'
import type { CompanySettingsForDeadlines } from '../deadline-config'

/**
 * Tax deadlines are Skatteverket's. A company on another ledger currency than
 * SEK gets none from any generation path: the nightly backfill, the new-year
 * run and a direct (settings change) generation. The mock is table-aware and
 * records every write, so "nothing was written for the USD company" is proven.
 */
const SETTINGS_ROW = {
  entity_type: 'aktiebolag', moms_period: 'monthly', f_skatt: true, preliminary_tax_monthly: 5000,
  vat_registered: true, pays_salaries: true, employer_registered: null, employer_seasonal: false,
  fiscal_year_start_month: 1, vat_taxable_base_over_40m: false, vat_has_eu_trade: false, vat_filing_method: 'electronic',
  periodisk_sammanstallning_enabled: false, periodisk_sammanstallning_period: 'monthly',
  periodisk_sammanstallning_filing_method: 'electronic', kontrolluppgifter_enabled: false, rot_rut_enabled: false,
  oss_enabled: false, ioss_enabled: false, intrastat_enabled: false, punktskatt_enabled: false, fyllnadsinbetalning_enabled: false,
}

function makeDb(companies: Record<string, string>) {
  const writes: Array<{ table: string; op: string; company?: unknown }> = []
  const from = vi.fn((table: string) => {
    let eqCompany: unknown
    const chain: Record<string, unknown> = {}
    const result = () => {
      if (table === 'company_settings') {
        return { data: Object.keys(companies).map((id) => ({ company_id: id, ...SETTINGS_ROW })), error: null }
      }
      if (table === 'companies') {
        return { data: Object.entries(companies).filter(([, c]) => c !== 'SEK').map(([id]) => ({ id })), error: null }
      }
      return { data: [], error: null }
    }
    const self = () => chain
    for (const m of ['select', 'order', 'is', 'gte', 'lte', 'not', 'or', 'neq', 'in']) chain[m] = vi.fn(self)
    chain.eq = vi.fn((col: string, val: unknown) => {
      if (col === 'company_id' || col === 'id') eqCompany = val
      return chain
    })
    chain.range = vi.fn(async () => result())
    chain.maybeSingle = vi.fn(async () => ({ data: { ledger_currency: companies[String(eqCompany)] ?? 'SEK' }, error: null }))
    chain.insert = vi.fn((rows: unknown) => {
      writes.push({ table, op: 'insert', company: (rows as Array<{ company_id?: unknown }>)[0]?.company_id })
      return { select: vi.fn(async () => ({ data: [], error: null })) }
    })
    chain.delete = vi.fn(() => {
      writes.push({ table, op: 'delete', company: undefined })
      const d: Record<string, unknown> = {}
      for (const m of ['is', 'not', 'or', 'neq', 'in', 'gte', 'lte']) d[m] = vi.fn(() => d)
      d.eq = vi.fn((col: string, val: unknown) => {
        if (col === 'company_id') writes[writes.length - 1].company = val
        return d
      })
      d.select = vi.fn(async () => ({ data: [], error: null }))
      d.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve)
      return d
    })
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve)
    return chain
  })
  return { supabase: { from } as unknown as SupabaseClient, writes }
}

describe('tax deadline generation on a non-SEK ledger', () => {
  it('backfill repairs the SEK company and writes nothing for the USD company', async () => {
    const { supabase, writes } = makeDb({ 'sek-co': 'SEK', 'usd-co': 'USD' })
    const result = await backfillMissingTaxDeadlines(supabase)

    expect(result.companiesScanned).toBe(1)
    expect(writes.filter((w) => w.company === 'usd-co')).toEqual([])
    expect(writes.some((w) => w.company === 'sek-co' && w.op === 'insert')).toBe(true)
  })

  it('backfill with only a USD company scans and repairs nothing', async () => {
    const { supabase, writes } = makeDb({ 'usd-co': 'USD' })
    const result = await backfillMissingTaxDeadlines(supabase)
    expect(result).toEqual({ companiesScanned: 0, companiesRepaired: 0, totalCreated: 0 })
    expect(writes).toEqual([])
  })

  it('the new-year run skips the USD company', async () => {
    const { supabase, writes } = makeDb({ 'sek-co': 'SEK', 'usd-co': 'USD' })
    const result = await generateNewYearDeadlines(supabase)
    expect(result.usersProcessed).toBe(1)
    expect(writes.filter((w) => w.company === 'usd-co')).toEqual([])
  })

  it('a direct generation for a USD company creates nothing and clears only its open system rows', async () => {
    const { supabase, writes } = makeDb({ 'usd-co': 'USD' })
    const result = await generateTaxDeadlinesForUser(supabase, 'usd-co', SETTINGS_ROW as unknown as CompanySettingsForDeadlines)
    expect(result).toEqual({ created: 0, deleted: 0 })
    expect(writes.filter((w) => w.op === 'insert')).toEqual([])
    expect(writes.filter((w) => w.op === 'delete').every((w) => w.table === 'deadlines' && w.company === 'usd-co')).toBe(true)
  })
})
