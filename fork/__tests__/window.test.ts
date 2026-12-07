import { describe, it, expect } from 'vitest'

import {
  daysBetween,
  distanceAlarms,
  freezeReason,
  MAX_COMMITS_BEHIND,
  MAX_DAYS_SINCE_GREEN,
  stockholmDayOfMonth,
} from '../lib/window'

// December 2026 is CET (UTC+1). 23:30 UTC on the 4th is already the 5th in Stockholm.
const stockholm = (day: number, hour = 12) =>
  new Date(Date.UTC(2026, 11, day, hour - 1, 0, 0))

describe('stockholmDayOfMonth', () => {
  it('reads the day in Swedish local time, not in UTC', () => {
    expect(stockholmDayOfMonth(new Date('2026-12-04T23:30:00Z'))).toBe(5)
    expect(stockholmDayOfMonth(new Date('2026-12-05T22:30:00Z'))).toBe(5)
    expect(stockholmDayOfMonth(new Date('2026-12-05T23:30:00Z'))).toBe(6)
  })
})

describe('freezeReason', () => {
  it('is open well away from both VAT deadlines', () => {
    for (const day of [1, 2, 3, 4, 13, 14, 15, 18, 27, 28, 30]) {
      expect(freezeReason(stockholm(day), false)).toBeNull()
    }
  })

  it('freezes from seven days before the 12th through the 12th itself', () => {
    expect(freezeReason(stockholm(4), false)).toBeNull()
    expect(freezeReason(stockholm(5), false)).toContain('12th')
    expect(freezeReason(stockholm(12), false)).toContain('12th')
    expect(freezeReason(stockholm(13), false)).toBeNull()
  })

  it('freezes from seven days before the 26th through the 26th itself', () => {
    expect(freezeReason(stockholm(18), false)).toBeNull()
    expect(freezeReason(stockholm(19), false)).toContain('26th')
    expect(freezeReason(stockholm(26), false)).toContain('26th')
    expect(freezeReason(stockholm(27), false)).toBeNull()
  })

  it('freezes for the whole of a year-end closing, whatever the date', () => {
    expect(freezeReason(stockholm(2), true)).toContain('closing is in progress')
  })

  it('judges the day in Stockholm, so a UTC evening on the 4th is already inside the window', () => {
    expect(freezeReason(new Date('2026-12-04T23:30:00Z'), false)).toContain('12th')
  })
})

describe('distanceAlarms', () => {
  it('raises nothing at or under either limit', () => {
    expect(distanceAlarms(MAX_COMMITS_BEHIND, MAX_DAYS_SINCE_GREEN)).toEqual([])
    expect(distanceAlarms(0, 0)).toEqual([])
  })

  it('alarms on more than 50 commits behind, and says so with the number', () => {
    const alarms = distanceAlarms(MAX_COMMITS_BEHIND + 1, 1)
    expect(alarms).toHaveLength(1)
    expect(alarms[0]).toContain('51 commits behind')
  })

  it('alarms on more than 14 days since the last green sync', () => {
    const alarms = distanceAlarms(0, 14.5)
    expect(alarms).toHaveLength(1)
    expect(alarms[0]).toContain('14.5 days ago')
  })

  it('reports both when both are over, and never on an unknown distance', () => {
    expect(distanceAlarms(60, 20)).toHaveLength(2)
    expect(distanceAlarms(null, null)).toEqual([])
  })
})

describe('daysBetween', () => {
  it('measures to one decimal', () => {
    expect(daysBetween(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-02T12:00:00Z'))).toBe(1.5)
  })
})
