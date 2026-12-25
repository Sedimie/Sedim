// src/sedim/jobs/types.ts

/** `running` with a `runAt` in the past means that the server doing it has stopped. */
export type JobState = 'waiting' | 'running' | 'done' | 'failed'

export interface Job {
  id: string
  name: string
  /** JSON */
  input: string
  state: JobState
  /** When it is due. While it runs: until when the server that runs it has it for itself. */
  runAt: Date
  /** Goes up each time a server takes the job, so an older holder can no longer change it. */
  attempts: number
  maxAttempts: number
  error: string | null
  createdAt: Date
  endedAt: Date | null
}

export interface JobsDb {
  /** Does nothing if a job with this id is there already. */
  add(job: Job): Promise<void>
  /** Jobs to do now, the longest waiting first. */
  due(names: string[], now: Date, limit: number): Promise<Job[]>
  /** In one step: changes the job only if it still has these `attempts` and one of these states. False if not. */
  change(job: Pick<Job, 'id' | 'attempts'>, change: Partial<Job>, when: { states: JobState[]; dueBefore?: Date }): Promise<boolean>
  find(id: string): Promise<Job | null>
  /** The newest first. */
  list(state: JobState, limit: number): Promise<Job[]>
  removeEnded(state: JobState, before: Date): Promise<void>
}
