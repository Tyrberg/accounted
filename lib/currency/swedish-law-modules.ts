/**
 * The product surfaces that encode Swedish law or assume a kronor ledger: VAT
 * (moms), Skatteverket connections, skattekonto, AGI and payroll, invoicing
 * (kronor VAT, OCR, bankgiro), the deadline calendar, INK2/SRU and the annual
 * report filing. A company whose ledger is kept in another currency than SEK
 * must not reach them: they would post kronor logic on another currency's
 * books. The ledger, SIE import and export, reports, parties, inbox and assets
 * stay.
 *
 * Pure and client-safe. The gates that use it (MCP tools/call, the v1 API
 * wrapper, the navigation) read the company's ledger currency themselves; this
 * file only says WHICH operations are Swedish-law ones.
 */

const MCP_SWEDISH_LAW_WORD =
  /(^|_)(vat|skatteverket|skattekonto|agi|salary|employee|employees|invoice|invoices|rot|rut|arsredovisning|payment|payments|deadline|deadlines|ink2|sru|kontrolluppgift|mileage)(_|$)/

/** Whether an MCP tool belongs to a Swedish-law module (by its name). */
export function isSwedishLawMcpTool(toolName: string): boolean {
  return MCP_SWEDISH_LAW_WORD.test(toolName)
}

const V1_SWEDISH_LAW_SEGMENT =
  /^\/api\/v1\/companies\/[^/]+\/(invoices|supplier-invoices|employees|salary|salary-runs|skatteverket|compliance)(\/|$)/
const V1_SWEDISH_LAW_REPORT = /^\/api\/v1\/companies\/[^/]+\/reports\/(vat|ink2|ne|sru|agi|arsredovisning)/

/** Whether a v1 API path belongs to a Swedish-law module. */
export function isSwedishLawV1Path(pathname: string): boolean {
  return V1_SWEDISH_LAW_SEGMENT.test(pathname) || V1_SWEDISH_LAW_REPORT.test(pathname)
}

/** The refusal text (English; the wire code carries the machine meaning). */
export function swedishLawRefusalMessage(ledgerCurrency: string): string {
  return `This feature applies Swedish law and needs a company that keeps its books in SEK; this company's ledger currency is ${ledgerCurrency}.`
}

export const SWEDISH_LAW_REFUSAL_CODE = 'MODULE_UNSUPPORTED_FOR_LEDGER_CURRENCY'
