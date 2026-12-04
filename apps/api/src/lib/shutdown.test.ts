import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exitGracefully } from './shutdown.ts'

describe('graceful exit', () => {
  const log = { info: vi.fn<(message: string) => void>(), error: vi.fn<(message: string, error?: unknown) => void>() }
  let target: EventEmitter
  let exit: ReturnType<typeof vi.fn<(code: number) => void>>

  beforeEach(() => {
    vi.useFakeTimers()
    target = new EventEmitter()
    exit = vi.fn<(code: number) => void>()
    log.info.mockClear()
    log.error.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs every step, including ones added later, then exits cleanly', async () => {
    const steps: Array<() => Promise<void>> = []
    exitGracefully(steps, { target, exit, log })
    const done: string[] = []
    steps.push(async () => void done.push('server'), async () => void done.push('sync'))
    target.emit('SIGTERM', 'SIGTERM')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
    expect(done.toSorted()).toEqual(['server', 'sync'])
  })

  it('waits for slow steps before exiting', async () => {
    let finish = () => {}
    exitGracefully([() => new Promise<void>((resolve) => (finish = resolve))], { target, exit, log })
    target.emit('SIGINT', 'SIGINT')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(exit).not.toHaveBeenCalled()
    finish()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
  })

  it('exits anyway once the timeout passes', async () => {
    exitGracefully([() => new Promise<void>(() => {})], { target, exit, log, timeoutMs: 3_000 })
    target.emit('SIGTERM', 'SIGTERM')
    await vi.advanceTimersByTimeAsync(2_999)
    expect(exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('exits at once on a second signal', async () => {
    exitGracefully([() => new Promise<void>(() => {})], { target, exit, log })
    target.emit('SIGTERM', 'SIGTERM')
    expect(exit).not.toHaveBeenCalled()
    target.emit('SIGINT', 'SIGINT')
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('still runs the other steps when one fails, and exits with an error', async () => {
    const other = vi.fn<() => Promise<void>>(async () => {})
    exitGracefully([() => Promise.reject(new Error('no')), other], { target, exit, log })
    target.emit('SIGTERM', 'SIGTERM')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(other).toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledWith('Shutdown step failed', new Error('no'))
  })
})
