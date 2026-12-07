import { describe, it, expect } from 'vitest'

import { parseStatus, serializeStatus, STATUS_SCHEMA_VERSION, type ForkSyncStatus } from '../lib/status'

const STATUS: ForkSyncStatus = {
  schemaVersion: STATUS_SCHEMA_VERSION,
  outcome: 'green',
  prUrl: 'https://github.com/Tyrberg/accounted/pull/42',
  upstreamSha: 'abcdef1234567890',
  commitsBehind: 3,
  daysSinceLastGreenSync: 0,
  errorSummary: null,
  timestamp: '2026-12-07T04:17:00.000Z',
  lastGreenAt: '2026-12-07T04:17:00.000Z',
}

describe('the status file', () => {
  it('round-trips through its serialised form', () => {
    expect(parseStatus(serializeStatus(STATUS))).toEqual(STATUS)
  })

  it('accepts a red and a deferred outcome with nulls where the schema allows them', () => {
    expect(parseStatus(serializeStatus({ ...STATUS, outcome: 'red', prUrl: null, errorSummary: 'gate failed' }))).not.toBeNull()
    expect(parseStatus(serializeStatus({ ...STATUS, outcome: 'deferred', upstreamSha: null, commitsBehind: null, daysSinceLastGreenSync: null, lastGreenAt: null }))).not.toBeNull()
  })

  it('refuses a schema version it does not know rather than guessing at its fields', () => {
    expect(parseStatus(JSON.stringify({ ...STATUS, schemaVersion: 2 }))).toBeNull()
  })

  it('refuses an outcome outside green, red and deferred', () => {
    expect(parseStatus(JSON.stringify({ ...STATUS, outcome: 'ok' }))).toBeNull()
  })

  it('refuses a missing field, a wrong type, and text that is not JSON', () => {
    const { prUrl: _omitted, ...withoutPr } = STATUS
    expect(parseStatus(JSON.stringify(withoutPr))).toBeNull()
    expect(parseStatus(JSON.stringify({ ...STATUS, commitsBehind: '3' }))).toBeNull()
    expect(parseStatus('{ not json')).toBeNull()
    expect(parseStatus('null')).toBeNull()
  })
})
