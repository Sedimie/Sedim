// src/sedim/jobs/cron.ts
// Finds the next time of a schedule such as '30 8 * * 1-5': minute, hour, day, month, weekday (0 and 7 are Sunday).

const MINUTE = 60_000
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const

function parse(cron: string): Set<number>[] {
  const fields = cron.trim().split(/\s+/)
  const wrong = () => new Error(`"${cron}" is not a schedule. Write five fields, such as '30 8 * * 1-5'`)
  if (fields.length !== 5) throw wrong()
  return fields.map((field, i) => {
    const [min, max] = RANGES[i]!
    const values = new Set<number>()
    for (const part of field.split(',')) {
      const [, range, first, last, step = '1'] = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part) ?? []
      if (!range || Number(step) === 0) throw wrong()
      const from = first === undefined ? min : Number(first)
      // '5/15' means from 5 on
      const to = last !== undefined ? Number(last) : first !== undefined && !part.includes('/') ? from : max
      if (from < min || to > max || from > to) throw wrong()
      for (let value = from; value <= to; value += Number(step)) values.add(value)
    }
    return values
  })
}

/** The first time after `after`. Throws if the schedule is not valid. */
export function nextTime(cron: string, timeZone: string, after: Date): Date {
  const [minutes, hours, days, months, weekdays] = parse(cron) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>]
  if (weekdays.has(7)) weekdays.add(0)
  const [, hourField, dayField, , weekdayField] = cron.trim().split(/\s+/) as [string, string, string, string, string]
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  const local = (time: number) => {
    const { year, month, day, hour, minute } = Object.fromEntries(format.formatToParts(time).map(p => [p.type, Number(p.value)])) as Record<string, number>
    return { month: month!, day: day!, hour: hour!, minute: minute!, weekday: new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay(), clock: Date.UTC(year!, month! - 1, day!, hour!, minute!) }
  }
  const { clock } = local(after.getTime())

  let time = (Math.floor(after.getTime() / MINUTE) + 1) * MINUTE
  for (const end = time + 5 * 366 * 24 * 60 * MINUTE; time < end; ) {
    const now = local(time)
    // as cron does: with both a day and a weekday, one of them is enough
    const isDay = dayField.startsWith('*') || weekdayField.startsWith('*') ? days.has(now.day) && weekdays.has(now.weekday) : days.has(now.day) || weekdays.has(now.weekday)
    if (!months.has(now.month) || !isDay || !hours.has(now.hour)) time += (60 - now.minute) * MINUTE
    // when clocks go back, an hour comes twice. A daily job runs once
    else if (!minutes.has(now.minute) || (now.clock <= clock && !hourField.startsWith('*'))) time += MINUTE
    else return new Date(time)
  }
  throw new Error(`"${cron}" never comes`)
}
