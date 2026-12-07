/**
 * When the weekly sync may touch the sync branch, and when it must alarm.
 *
 * Pure functions only: the caller passes the clock, so the calendar rules are
 * unit-tested without faking timers.
 *
 * The freeze is a standing rule from the operator, not a heuristic: a fork
 * change that lands within a week before a VAT deadline (the 12th and the 26th)
 * or during a year-end closing is the change that breaks a filing. Nothing is
 * pushed or merged in those windows, and a deferred week is never an alarm.
 */

/** Monthly VAT deadlines, as days of the month in Europe/Stockholm. */
export const VAT_DEADLINE_DAYS: readonly number[] = [12, 26]

/** The freeze starts this many calendar days before each deadline, and ends on it. */
export const FREEZE_LEAD_DAYS = 7

/** More upstream commits than this behind is an alarm. */
export const MAX_COMMITS_BEHIND = 50

/** More days than this since the last green sync is an alarm. */
export const MAX_DAYS_SINCE_GREEN = 14

const STOCKHOLM_DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Stockholm',
  day: 'numeric',
})

/** Day of the month for `now`, read in Swedish local time. The box may run in UTC. */
export function stockholmDayOfMonth(now: Date): number {
  return Number(STOCKHOLM_DAY.format(now))
}

/**
 * Why the sync must not touch the sync branch right now, or null when it may.
 *
 * The window is inclusive at both ends: days 5 to 12 and 19 to 26 for the
 * current deadlines. The deadline day itself is inside the freeze because a
 * push that lands on the deadline is still a push during the filing.
 */
export function freezeReason(now: Date, closingInProgress: boolean): string | null {
  if (closingInProgress) {
    return 'a year-end closing is in progress (FORK_SYNC_CLOSING_IN_PROGRESS=1)'
  }
  const day = stockholmDayOfMonth(now)
  for (const deadline of VAT_DEADLINE_DAYS) {
    if (day >= deadline - FREEZE_LEAD_DAYS && day <= deadline) {
      return `day ${day} is within ${FREEZE_LEAD_DAYS} days of the VAT deadline on the ${deadline}th`
    }
  }
  return null
}

/** Whole-and-fractional days between two instants, rounded to one decimal. */
export function daysBetween(earlier: Date, later: Date): number {
  const days = (later.getTime() - earlier.getTime()) / 86_400_000
  return Math.round(days * 10) / 10
}

/**
 * The distance alarms, one line each. `null` means "not known yet" (no
 * upstream read, or no green sync on record) and never raises an alarm on its
 * own: an unknown distance is reported by the plumbing checks, not guessed at.
 */
export function distanceAlarms(commitsBehind: number | null, daysSinceGreen: number | null): string[] {
  const alarms: string[] = []
  if (commitsBehind !== null && commitsBehind > MAX_COMMITS_BEHIND) {
    alarms.push(
      `[distance] the fork is ${commitsBehind} commits behind upstream, over the limit of ${MAX_COMMITS_BEHIND}`,
    )
  }
  if (daysSinceGreen !== null && daysSinceGreen > MAX_DAYS_SINCE_GREEN) {
    alarms.push(
      `[distance] the last green sync was ${daysSinceGreen} days ago, over the limit of ${MAX_DAYS_SINCE_GREEN} days`,
    )
  }
  return alarms
}
