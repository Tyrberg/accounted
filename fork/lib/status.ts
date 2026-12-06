/**
 * The machine-readable result of the weekly sync, read by the operator's
 * scheduler (see fork/README.md, "The status file").
 *
 * Written only by `sync --sync-pr`, to fork/state/status.json, which is
 * gitignored like the rest of fork/state/. The schema is versioned: a reader
 * must refuse a version it does not know rather than guess at its fields.
 */

export const STATUS_PATH = 'fork/state/status.json'
export const STATUS_SCHEMA_VERSION = 1

/**
 * green: the sync branch was built, every gate passed in it, it was pushed, and
 *        the sync PR is open at upstreamSha.
 * red: something failed in this run. The branch may or may not have been
 *        pushed, and prUrl is whatever sync PR is open after the run, which may
 *        sit at an older upstream tip than upstreamSha. Only green means the PR
 *        is at upstreamSha.
 * deferred: the run was inside the freeze window or during a closing, so the
 *        sync branch was not touched. This is neither green nor red, and it
 *        never queues a fix.
 */
export type StatusOutcome = 'green' | 'red' | 'deferred'

export interface ForkSyncStatus {
  schemaVersion: typeof STATUS_SCHEMA_VERSION
  outcome: StatusOutcome
  /**
   * The sync PR's URL when one is open after this run, otherwise null. On a red
   * run this can be an older PR that this run did not update (see `outcome`).
   */
  prUrl: string | null
  /** Upstream's tip as read by this run, or null when upstream was not read. */
  upstreamSha: string | null
  /** Upstream commits not in the checkout this run read, or null when unknown. */
  commitsBehind: number | null
  /**
   * Days between the previous green sync and this run, or null when there has
   * been no green sync on record. Measured before this run, so the run that
   * ends a long gap still reports the gap.
   */
  daysSinceLastGreenSync: number | null
  /** One line per reason the run is red, joined with "; ". Null when not red. */
  errorSummary: string | null
  /** ISO 8601 instant of this run. */
  timestamp: string
  /** ISO 8601 instant of the last green run, or null when there has never been one. */
  lastGreenAt: string | null
}

export function serializeStatus(status: ForkSyncStatus): string {
  return `${JSON.stringify(status, null, 2)}\n`
}

const OUTCOMES: readonly StatusOutcome[] = ['green', 'red', 'deferred']

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * Parse a status file. Returns null for anything that is not exactly this
 * schema version and shape, so a reader can say "unreadable" instead of acting
 * on a half-written or foreign file.
 */
export function parseStatus(raw: string): ForkSyncStatus | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== STATUS_SCHEMA_VERSION) return null
  if (typeof record.outcome !== 'string' || !OUTCOMES.includes(record.outcome as StatusOutcome)) return null
  if (
    !isStringOrNull(record.prUrl) ||
    !isStringOrNull(record.upstreamSha) ||
    !isNumberOrNull(record.commitsBehind) ||
    !isNumberOrNull(record.daysSinceLastGreenSync) ||
    !isStringOrNull(record.errorSummary) ||
    typeof record.timestamp !== 'string' ||
    !isStringOrNull(record.lastGreenAt)
  ) {
    return null
  }
  return record as unknown as ForkSyncStatus
}
