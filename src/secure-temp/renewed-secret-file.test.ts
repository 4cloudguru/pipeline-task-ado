/**
 * SCOPE — what a green run here does and does not claim.
 *
 * DOES claim: the first secret is written before the promise resolves, mode
 * 0600; every interval replaces it in one step and leaves no second file; a
 * failed request or a failed replacement keeps the current secret, warns, and
 * does not stop the next attempt; once the caller has deleted the file, no
 * secret is requested or written again; every secret is registered with the
 * masker before it reaches the disk; the timer does not keep the process alive.
 *
 * Does NOT claim: that a cloud SDK reads the file again when its session ends.
 * That is a property of the consumer's tool, and is stated in each consumer.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  debug: vi.fn(),
  setSecret: vi.fn<(value: string) => void>(),
  warning: vi.fn<(message: string) => void>(),
  renameSync: vi.fn(),
}))

vi.mock('azure-pipelines-task-lib/task.js', () => ({
  debug: h.debug,
  setSecret: h.setSecret,
  warning: h.warning,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, renameSync: h.renameSync }
})

const { SECRET_RENEWAL_INTERVAL_MS, writeRenewedSecretFile } =
  await import('./renewed-secret-file.js')
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')

let dir: string
let file: string
/** What the next requests answer with, in order. */
let answers: (() => Promise<string>)[]
const request = vi.fn(() => answers.shift()!())

const issue = (...secrets: string[]) => {
  answers = secrets.map((secret) => () => Promise.resolve(secret))
}
const nextInterval = () => vi.advanceTimersByTimeAsync(SECRET_RENEWAL_INTERVAL_MS)
const read = () => readFileSync(file, 'utf8')

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'renewed-secret-'))
  file = join(dir, 'token.jwt')
  request.mockClear()
  h.setSecret.mockReset()
  h.warning.mockReset()
  h.renameSync.mockReset().mockImplementation(realFs.renameSync)
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('writeRenewedSecretFile', () => {
  it('writes the first secret at once, and a new one at every interval', async () => {
    issue('first', 'second', 'third')
    await writeRenewedSecretFile(file, request)
    expect(read()).toBe('first')
    await nextInterval()
    expect(read()).toBe('second')
    await nextInterval()
    expect(read()).toBe('third')
    expect(readdirSync(dir)).toEqual(['token.jwt'])
    expect(h.warning).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')(
    'only the owner can read the renewed file too',
    async () => {
      issue('first', 'second')
      await writeRenewedSecretFile(file, request)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      await nextInterval()
      expect(statSync(file).mode & 0o777).toBe(0o600)
    },
  )

  it('registers every secret with the masker before it is on disk', async () => {
    const onDisk: boolean[] = []
    h.setSecret.mockImplementation((secret) => {
      const contents = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8'))
      onDisk.push(contents.includes(secret))
    })
    issue('first', 'second')
    await writeRenewedSecretFile(file, request)
    await nextInterval()
    expect(h.setSecret.mock.calls.flat()).toEqual(['first', 'second'])
    expect(onDisk).toEqual([false, false])
  })

  it('passes a failure of the first request on, and sets no timer', async () => {
    answers = [() => Promise.reject(new Error('no answer'))]
    await expect(writeRenewedSecretFile(file, request)).rejects.toThrow('no answer')
    expect(existsSync(file)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the secret when a renewal fails, warns, and tries again', async () => {
    answers = [
      () => Promise.resolve('first'),
      () => Promise.reject(new Error('no answer')),
      () => Promise.resolve('third'),
    ]
    await writeRenewedSecretFile(file, request)
    await nextInterval()
    expect(read()).toBe('first')
    expect(h.warning.mock.calls.flat()).toEqual([
      expect.stringMatching(/Could not renew the sign-in token.*in 2 minutes.*no answer/),
    ])
    await nextInterval()
    expect(read()).toBe('third')
  })

  it('leaves no second file behind when the file cannot be replaced', async () => {
    issue('first', 'second', 'third')
    await writeRenewedSecretFile(file, request)
    h.renameSync.mockImplementationOnce(() => {
      throw new Error('EPERM: the file is in use')
    })
    await nextInterval()
    expect(read()).toBe('first')
    expect(readdirSync(dir)).toEqual(['token.jwt'])
    expect(h.warning.mock.calls.flat()).toEqual([expect.stringContaining('EPERM')])
    await nextInterval()
    expect(read()).toBe('third')
  })

  it('stops, without another request, once the file is deleted', async () => {
    issue('first')
    await writeRenewedSecretFile(file, request)
    unlinkSync(file)
    await nextInterval()
    expect(request).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['answers', () => Promise.resolve('late')],
    ['fails', () => Promise.reject(new Error('late'))],
  ])('writes and reports nothing when a request %s after the deletion', async (_, answer) => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    answers = [() => Promise.resolve('first'), () => pending.then(answer)]
    await writeRenewedSecretFile(file, request)
    await nextInterval()
    unlinkSync(file)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(request).toHaveBeenCalledTimes(2)
    expect(readdirSync(dir)).toEqual([])
    expect(h.warning).not.toHaveBeenCalled()
  })

  it('does not keep the process alive', async () => {
    vi.useRealTimers()
    const setTimer = vi.spyOn(globalThis, 'setInterval')
    issue('first')
    await writeRenewedSecretFile(file, request)
    const timer = setTimer.mock.results[0]!.value as NodeJS.Timeout
    setTimer.mockRestore()
    expect(timer.hasRef()).toBe(false)
    clearInterval(timer)
  })
})
