import { describe, expect, it } from 'vitest'
import { nextTime } from '../cron'

const next = (cron: string, after: string, zone = 'UTC') => nextTime(cron, zone, new Date(after)).toISOString()

describe('nextTime', () => {
  it('finds the next time', () => {
    expect(next('* * * * *', '2026-01-01T00:00:30Z')).toBe('2026-01-01T00:01:00.000Z')
    expect(next('*/15 * * * *', '2026-01-01T00:15:00Z')).toBe('2026-01-01T00:30:00.000Z')
    expect(next('30 8 * * 1-5', '2026-01-02T08:30:00Z')).toBe('2026-01-05T08:30:00.000Z') // Friday to Monday
    expect(next('0 0 1 1 *', '2026-01-01T00:00:00Z')).toBe('2027-01-01T00:00:00.000Z')
    expect(next('0 12 29 2 *', '2026-01-01T00:00:00Z')).toBe('2028-02-29T12:00:00.000Z')
    expect(next('0 0 * * 7', '2026-01-01T00:00:00Z')).toBe('2026-01-04T00:00:00.000Z')
    expect(next('0 0 13 * 5', '2026-01-03T00:00:00Z')).toBe('2026-01-09T00:00:00.000Z') // a 13th or a Friday
    expect(next('5,50-52 3 * * *', '2026-01-01T03:50:00Z')).toBe('2026-01-01T03:51:00.000Z')
  })

  it('knows time zones and their clock changes', () => {
    expect(next('0 8 * * *', '2026-07-01T07:00:00Z', 'Europe/Berlin')).toBe('2026-07-02T06:00:00.000Z')
    expect(next('0 8 * * *', '2026-07-01T00:00:00Z', 'Asia/Kolkata')).toBe('2026-07-01T02:30:00.000Z')
    // 01:30 comes twice in London on 25 October 2026: a daily job runs once, one for every half hour each time
    expect(next('30 1 * * *', '2026-10-25T00:30:00Z', 'Europe/London')).toBe('2026-10-26T01:30:00.000Z')
    expect(next('*/30 * * * *', '2026-10-25T00:30:00Z', 'Europe/London')).toBe('2026-10-25T01:00:00.000Z')
  })

  it('refuses what is not a schedule', () => {
    for (const wrong of ['', '* * * *', '60 * * * *', '* * 0 * *', '5-1 * * * *', '*/0 * * * *', 'a * * * *', '0 0 30 2 *']) expect(() => nextTime(wrong, 'UTC', new Date()), wrong).toThrow()
    expect(() => nextTime('* * * * *', 'Mars/Base', new Date())).toThrow()
  })
})
