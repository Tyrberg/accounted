import { describe, expect, it } from 'vitest'
import { isSwedishLawMcpTool, isSwedishLawV1Path } from '../swedish-law-modules'

describe('Swedish-law module classification', () => {
  it.each([
    'gnubok_get_vat_report', 'gnubok_vat_declaration_submit', 'gnubok_connect_skatteverket', 'gnubok_send_invoice',
    'gnubok_list_supplier_invoices', 'gnubok_create_salary_run', 'gnubok_generate_agi', 'gnubok_list_employees',
    'gnubok_book_skattekonto_row', 'gnubok_generate_rot_rut_file', 'gnubok_preview_arsredovisning',
  ])('treats MCP tool %s as Swedish-law', (tool) => expect(isSwedishLawMcpTool(tool)).toBe(true))

  it.each([
    'gnubok_create_journal_entry', 'gnubok_import_sie', 'gnubok_get_trial_balance', 'gnubok_list_accounts',
    'gnubok_year_end_close', 'gnubok_list_transactions',
  ])('keeps MCP tool %s available', (tool) => expect(isSwedishLawMcpTool(tool)).toBe(false))

  it('classifies v1 paths', () => {
    expect(isSwedishLawV1Path('/api/v1/companies/c1/invoices')).toBe(true)
    expect(isSwedishLawV1Path('/api/v1/companies/c1/salary-runs/x')).toBe(true)
    expect(isSwedishLawV1Path('/api/v1/companies/c1/skatteverket/vat')).toBe(true)
    expect(isSwedishLawV1Path('/api/v1/companies/c1/reports/vat')).toBe(true)
    expect(isSwedishLawV1Path('/api/v1/companies/c1/journal-entries')).toBe(false)
    expect(isSwedishLawV1Path('/api/v1/companies/c1/reports/trial-balance')).toBe(false)
    expect(isSwedishLawV1Path('/api/v1/companies/c1/imports/sie')).toBe(false)
  })
})
