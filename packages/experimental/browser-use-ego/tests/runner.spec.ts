/** Real-process coverage for the host `ego-browser` CLI runner, resolution, and UTF-8 bounds. */

import { afterEach, expect, it } from 'vitest'
import { EgoBrowserError } from '../src/errors.ts'
import { boundUtf8Text, createEgoCliRunner, MACOS_EGO_LITE_CLI, resolveEgoExecutable } from '../src/runner.ts'

const savedEnv = new Map<string, string | undefined>()

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  process.env[key] = value
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  savedEnv.clear()
})

it('resolves explicit paths verbatim and applies platform defaults when omitted', () => {
  expect(resolveEgoExecutable('/custom/ego-browser', 'darwin', () => true)).toBe('/custom/ego-browser')
  expect(resolveEgoExecutable(undefined, 'darwin', candidate => candidate === MACOS_EGO_LITE_CLI)).toBe(MACOS_EGO_LITE_CLI)
  expect(resolveEgoExecutable(undefined, 'darwin', () => false)).toBe('ego-browser')
  expect(resolveEgoExecutable(undefined, 'win32', () => true)).toBe('ego-browser')
  expect(resolveEgoExecutable(undefined, 'linux', () => true)).toBe('ego-browser')
})

it('bounds UTF-8 text at exact, tiny, and multibyte boundaries without splitting code points', () => {
  expect(boundUtf8Text('hello', 5)).toEqual({ text: 'hello', truncated: false })

  const truncatedAscii = boundUtf8Text('a'.repeat(100), 40)
  expect(truncatedAscii.truncated).toBe(true)
  expect(Buffer.byteLength(truncatedAscii.text, 'utf8')).toBeLessThanOrEqual(40)
  expect(truncatedAscii.text).toContain('[output truncated to 40 bytes]')

  const tinyCjk = boundUtf8Text('你好世界', 5)
  expect(tinyCjk).toEqual({ text: '你', truncated: true })
  expect(Buffer.byteLength(tinyCjk.text, 'utf8')).toBe(3)

  const tinyEmoji = boundUtf8Text('🚀🎉✨', 7)
  expect(tinyEmoji).toEqual({ text: '🚀', truncated: true })
  expect(Buffer.byteLength(tinyEmoji.text, 'utf8')).toBe(4)

  const exactMultibyte = boundUtf8Text('你好', 6)
  expect(exactMultibyte).toEqual({ text: '你好', truncated: false })
})

it('pipes UTF-8 stdin and scrubs secrets and DSH_* variables from spawned children', async () => {
  setEnv('DEEPSEEK_API_KEY', 'secret-api-key')
  setEnv('MY_CUSTOM_TOKEN', 'secret-token')
  setEnv('DSH_RUNNER_TEST_MARKER', 'internal-dsh-value')

  const runner = createEgoCliRunner({ executable: process.execPath, maxOutputBytes: 65_536 })
  const script = [
    'const chunks = [];',
    'process.stdin.setEncoding("utf8");',
    'for await (const chunk of process.stdin) chunks.push(chunk);',
    'process.stdout.write(JSON.stringify({',
    '  input: chunks.join(""),',
    '  hasApiKey: "DEEPSEEK_API_KEY" in process.env,',
    '  hasToken: "MY_CUSTOM_TOKEN" in process.env,',
    '  hasDsh: "DSH_RUNNER_TEST_MARKER" in process.env,',
    '}));',
  ].join('\n')
  const outcome = await runner.run(['-e', script], new AbortController().signal, 15_000, '你好 ego-browser 🚀')
  expect(outcome.exitCode).toBe(0)
  expect(outcome.signal).toBeNull()
  expect(JSON.parse(outcome.stdout)).toEqual({
    input: '你好 ego-browser 🚀',
    hasApiKey: false,
    hasToken: false,
    hasDsh: false,
  })
})

it('rejects pre-aborted calls without spawning and cancels running children', async () => {
  const runner = createEgoCliRunner({ executable: process.execPath, maxOutputBytes: 65_536 })
  const aborted = new AbortController()
  aborted.abort(new Error('already canceled'))
  await expect(runner.run(['skill'], aborted.signal, 10_000)).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_CANCELED',
  })

  const live = new AbortController()
  const running = runner.run(
    ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'],
    live.signal,
    30_000,
  )
  setTimeout(() => { live.abort(new Error('cancel live child')) }, 150)
  await expect(running).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_CANCELED',
  })
})

it('reports timeout, output limit, missing binary, inner failure on exit 0, and non-zero exit', async () => {
  const smallRunner = createEgoCliRunner({ executable: process.execPath, maxOutputBytes: 32 })
  await expect(
    smallRunner.run(['-e', 'setInterval(() => {}, 1000)'], new AbortController().signal, 150),
  ).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_EXECUTION_TIMEOUT',
    details: { timedOut: true },
  })

  await expect(
    smallRunner.run(['-e', 'process.stdout.write("x".repeat(512))'], new AbortController().signal, 15_000),
  ).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_OUTPUT_LIMIT',
  })

  await expect(
    smallRunner.run(['-e', 'process.stderr.write("y".repeat(512))'], new AbortController().signal, 15_000),
  ).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_OUTPUT_LIMIT',
  })

  const missingRunner = createEgoCliRunner({
    executable: '/definitely-missing-dsh-ego-browser-binary-for-test',
    maxOutputBytes: 4096,
  })
  await expect(missingRunner.run(['skill'], new AbortController().signal, 10_000, 'console.log(1)')).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_CLI_UNAVAILABLE',
  })

  const runner = createEgoCliRunner({ executable: process.execPath, maxOutputBytes: 65_536 })
  await expect(
    runner.run(['-e', 'process.stderr.write("ego\'s nodejs process exited with code 7\\n")'], new AbortController().signal, 15_000),
  ).rejects.toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_PROCESS_FAILED',
    details: { exitCode: 7 },
  })

  const failed = await runner.run(
    ['-e', 'process.stderr.write("boom\\n"); process.exit(3)'],
    new AbortController().signal,
    15_000,
  )
  expect(failed).toEqual({ exitCode: 3, signal: null, stdout: '', stderr: 'boom\n' })
  expect(new EgoBrowserError('EGO_PROTOCOL_ERROR', 'bad payload')).toMatchObject({
    name: 'EgoBrowserError',
    code: 'EGO_PROTOCOL_ERROR',
    details: undefined,
  })
})
