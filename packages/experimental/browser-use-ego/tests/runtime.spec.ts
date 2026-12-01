/** Per-Session Ego Task Space lifecycle, control handoff, screenshots, and failure handling. */

import { mkdir, writeFile } from 'node:fs/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { EgoBrowserRuntime } from '../src/runtime.ts'
import type { ResolvedEgoConfig } from '../src/runtime.ts'
import { createFakeEgoRunner, createFakeEgoState, PNG_1X1_BASE64 } from './fixtures/ego-runtime.ts'
import type { FakeEgoState } from './fixtures/ego-runtime.ts'

class InertModel extends LlmAdapter {
  async * stream(): AsyncIterable<StreamChunk> {
    throw new Error('Ego runtime unit tests do not invoke the Session model')
  }
}

let ctx: Context
let first: Agent
let second: Agent
let fake: FakeEgoState

function baseConfig(overrides: Partial<ResolvedEgoConfig> = {}): ResolvedEgoConfig {
  return {
    executable: 'ego-browser',
    spaceNamePrefix: 'dsh',
    closeSpaceOnDispose: true,
    operationTimeoutMs: 10_000,
    shutdownGraceMs: 5_000,
    maxOutputBytes: 65_536,
    maxScreenshotsPerCall: 2,
    ...overrides,
  }
}

beforeEach(async () => {
  fake = createFakeEgoState()
  ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter(['fixture'], new InertModel())
  const harness = await mountAgentLoopTestHarness(ctx)
  first = await harness.create(SessionId('ego-first'), { provider: 'fixture', model: 'vision' })
  second = await harness.create(SessionId('ego-second'), { provider: 'fixture', model: 'vision' })
})

afterEach(async () => {
  await ctx.fiber.dispose()
})

it('isolates concurrent Sessions in separate Task Spaces, supports profileId, and admits screenshots', async () => {
  const runtime = new EgoBrowserRuntime(ctx, baseConfig({ profileId: 'work-profile' }), createFakeEgoRunner(fake))
  const [r1, r2] = await Promise.all([
    runtime.exec(first, {
      script: 'await page.goto("https://one.example"); console.log(await page.snapshot()); await attachScreenshot(); return { ok: true }',
    }, new AbortController().signal),
    runtime.exec(second, {
      script: 'await page.goto("https://two.example"); console.error("notice"); return "second-done"',
    }, new AbortController().signal),
  ])
  expect(fake.spaces).toHaveLength(2)
  expect(fake.spaces.every(space => space.profileId === 'work-profile')).toBe(true)
  expect(r1.content[0]).toMatchObject({ type: 'text' })
  const text1 = r1.content[0]?.type === 'text' ? r1.content[0].text : ''
  expect(text1).toContain('https://one.example')
  expect(text1).toContain('[return]')
  expect(text1).toContain('"ok": true')
  expect(r1.content[1]).toEqual({ type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' })

  const text2 = r2.content[0]?.type === 'text' ? r2.content[0].text : ''
  expect(text2).toContain('second-done')
  expect(text2).toContain('[stderr]')
  expect(text2).toContain('notice')

  await runtime.dispose()
  expect(fake.spaces).toEqual([])
})

it('respects handOff and user-owned kept spaces until takeOver or claim is requested explicitly', async () => {
  const runtime = new EgoBrowserRuntime(ctx, baseConfig(), createFakeEgoRunner(fake))
  await runtime.exec(first, { script: 'await page.goto("https://login.example"); await task.handOff()' }, new AbortController().signal)
  expect(fake.spaces[0]?.ownership).toBe('agentDelegatedToUser')

  await expect(
    runtime.exec(first, { script: 'console.log(await page.url())' }, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'EGO_USER_IN_CONTROL' })

  const resumed = await runtime.exec(
    first,
    { script: 'console.log(await page.url())', takeOver: true },
    new AbortController().signal,
  )
  expect(resumed.content[0]?.type === 'text' ? resumed.content[0].text : '').toContain('https://login.example')

  await runtime.exec(first, { script: 'await task.finish({ keep: ["p1"] })' }, new AbortController().signal)
  expect(fake.spaces[0]?.ownership).toBe('user')

  await expect(
    runtime.exec(first, { script: 'console.log("hi")' }, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'EGO_SPACE_USER_OWNED' })

  const reclaimed = await runtime.exec(
    first,
    { script: 'console.log(await page.url())', claim: true },
    new AbortController().signal,
  )
  expect(reclaimed.content[0]?.type === 'text' ? reclaimed.content[0].text : '').toContain('https://login.example')
  await runtime.dispose()
  expect(fake.spaces).toEqual([])
})

it('reopens a fresh Task Space after script finish() or after reporting an external space closure', async () => {
  const runtime = new EgoBrowserRuntime(ctx, baseConfig(), createFakeEgoRunner(fake))
  const closed = await runtime.exec(first, { script: 'await task.finish({ keep: [] })' }, new AbortController().signal)
  expect(closed.content[0]?.type === 'text' ? closed.content[0].text : '').toContain('| closed |')
  expect(fake.spaces).toEqual([])

  await runtime.exec(first, { script: 'await page.goto("https://fresh.example")' }, new AbortController().signal)
  expect(fake.spaces).toHaveLength(1)
  expect(fake.spaces[0]?.id).toBe(2)

  // Simulate user closing the space outside DSH.
  fake.spaces.length = 0
  await expect(
    runtime.exec(first, { script: 'console.log("stale")' }, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'EGO_SPACE_CLOSED', details: { spaceId: 2 } })

  await runtime.exec(first, { script: 'await page.goto("https://recovered.example")' }, new AbortController().signal)
  expect(fake.spaces).toHaveLength(1)
  expect(fake.spaces[0]?.id).toBe(3)
  await runtime.dispose()
})

it('leaves user-controlled spaces open during teardown and honors closeSpaceOnDispose: false', async () => {
  const warn = vi.spyOn(ctx.logger, 'warn')
  const runtime = new EgoBrowserRuntime(ctx, baseConfig(), createFakeEgoRunner(fake))
  await runtime.exec(first, { script: 'await task.handOff()' }, new AbortController().signal)
  await runtime.dispose()
  expect(fake.spaces).toHaveLength(1)
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('user currently holds control'))

  // Also cover already-closed space during closeSpace and user-owned claim-then-close during teardown.
  const runtime2 = new EgoBrowserRuntime(ctx, baseConfig(), createFakeEgoRunner(fake))
  await runtime2.exec(first, { script: 'await task.finish({ keep: ["p1"] })' }, new AbortController().signal)
  await runtime2.exec(second, { script: 'await page.goto("https://gone.example")' }, new AbortController().signal)
  fake.spaces.pop()
  await runtime2.dispose()
  expect(fake.spaces).toHaveLength(1)

  const keepRuntime = new EgoBrowserRuntime(ctx, baseConfig({ closeSpaceOnDispose: false }), createFakeEgoRunner(fake))
  await keepRuntime.exec(first, { script: 'await page.goto("https://keep.example")' }, new AbortController().signal)
  const countBeforeDispose = fake.spaces.length
  await keepRuntime.dispose()
  expect(fake.spaces).toHaveLength(countBeforeDispose)
})

it('reports script errors, screenshot caps, non-serializable returns, and guide lookups', async () => {
  const runtime = new EgoBrowserRuntime(ctx, baseConfig({ maxScreenshotsPerCall: 1 }), createFakeEgoRunner(fake))

  const guide = await runtime.guide({}, new AbortController().signal)
  expect(guide.content[0]?.type === 'text' ? guide.content[0].text : '').toContain('[ego-browser:skill] end of guide')
  expect(fake.spaces).toEqual([])

  const topic = await runtime.guide({ topic: 'page.click' }, new AbortController().signal)
  expect(topic.content[0]?.type === 'text' ? topic.content[0].text : '').toContain('page.click(selector, options?)')

  fake.guideText = ''
  const emptyGuide = await runtime.guide({}, new AbortController().signal)
  expect(emptyGuide.content[0]).toEqual({ type: 'text', text: '(ego-browser returned empty guide output)' })

  await expect(
    runtime.exec(first, { script: 'const e = new Error("blocked"); e.error_code = "EGO_TASK_SPACE_USER_IN_CONTROL"; throw e' }, new AbortController().signal),
  ).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
    details: { egoCode: 'EGO_TASK_SPACE_USER_IN_CONTROL' },
  })

  await expect(
    runtime.exec(first, { script: 'await attachScreenshot(); await attachScreenshot()' }, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'EGO_PROCESS_FAILED' })

  const bigIntReturn = await runtime.exec(first, { script: 'return 123n' }, new AbortController().signal)
  expect(bigIntReturn.content[0]?.type === 'text' ? bigIntReturn.content[0].text : '').toContain('123')

  await runtime.dispose()
  await expect(runtime.guide({}, new AbortController().signal)).rejects.toMatchObject({ code: 'EGO_CANCELED' })
})

it('rolls back spaces created when cancellation races open or reopen', async () => {
  const warn = vi.spyOn(ctx.logger, 'warn')
  const openStarted: PromiseWithResolvers<void> = Promise.withResolvers()
  const releaseOpen: PromiseWithResolvers<void> = Promise.withResolvers()
  const runner = createFakeEgoRunner(fake)
  let phase = 'open-race'

  fake.afterRun = async (args, outcome) => {
    if (phase === 'open-race' && args[0] === 'nodejs') {
      phase = 'open-done'
      openStarted.resolve()
      await releaseOpen.promise
    }
    return outcome
  }

  const runtime = new EgoBrowserRuntime(ctx, baseConfig(), runner)
  const call = runtime.exec(first, { script: 'console.log("x")' }, new AbortController().signal)
  await openStarted.promise
  const disposing = runtime.dispose()
  releaseOpen.resolve()
  await expect(call).rejects.toThrow()
  await disposing
  expect(fake.spaces).toEqual([])

  // Rollback failure logs a warning without hiding the cancellation.
  fake.afterRun = undefined
  const runtime2 = new EgoBrowserRuntime(ctx, baseConfig(), runner)
  await runtime2.exec(first, { script: 'await task.finish({ keep: [] })' }, new AbortController().signal)
  const controller = new AbortController()
  let failClose = false
  fake.beforeRun = () => (failClose ? { exitCode: 1, signal: null, stdout: '', stderr: 'close refused' } : undefined)
  fake.afterRun = async (args, outcome) => {
    if (!failClose && args[0] === 'nodejs') {
      failClose = true
      controller.abort(new Error('cancel reopen'))
    }
    return outcome
  }
  await expect(
    runtime2.exec(first, { script: 'console.log("y")' }, controller.signal),
  ).rejects.toMatchObject({ code: 'EGO_CANCELED' })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('rollback cleanup'))
  fake.beforeRun = undefined
  fake.afterRun = undefined
  await runtime2.dispose()
})

it('rejects protocol violations, invalid screenshots, guide failures, and cleanup failures loudly', async () => {
  const runner = createFakeEgoRunner(fake)
  const runtime = new EgoBrowserRuntime(ctx, baseConfig(), runner)

  // Missing open metadata on exit 0.
  fake.beforeRun = () => ({ exitCode: 0, signal: null, stdout: 'noop', stderr: '' })
  await expect(runtime.exec(first, { script: 'console.log(1)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Open non-zero exit with signal.
  fake.beforeRun = () => ({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' })
  await expect(runtime.exec(first, { script: 'console.log(1)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
  })

  // Guide failure (exit code and signal termination).
  fake.beforeRun = () => ({ exitCode: 2, signal: null, stdout: '', stderr: 'Unknown command: skill' })
  await expect(runtime.guide({}, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
  })
  fake.beforeRun = () => ({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' })
  await expect(runtime.guide({ topic: 'page.click' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
  })

  // Open cleanly first, then inject malformed/missing exec metadata and bad screenshots.
  fake.beforeRun = undefined
  await runtime.exec(first, { script: 'console.log("ready")' }, new AbortController().signal)

  // Missing exec metadata with exit 0.
  fake.beforeRun = () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' })
  await expect(runtime.exec(first, { script: 'console.log(2)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Missing exec metadata with non-zero exit.
  fake.beforeRun = () => ({ exitCode: 1, signal: null, stdout: '', stderr: 'crash' })
  await expect(runtime.exec(first, { script: 'console.log(2)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
  })

  // Non-ENOENT metadata read failure (directory at result.json).
  fake.beforeRun = async (_args, _signal, stdin) => {
    const match = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    if (match?.[1] !== undefined) await mkdir(JSON.parse(match[1]) as string)
    return { exitCode: 0, signal: null, stdout: '', stderr: '' }
  }
  await expect(runtime.exec(first, { script: 'console.log(3)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Script error without stdout/stderr output tail.
  fake.beforeRun = async (_args, _signal, stdin) => {
    const match = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    if (match?.[1] !== undefined) {
      await writeFile(JSON.parse(match[1]) as string, JSON.stringify({
        status: 'script_error',
        spaceId: 1,
        error: { name: 'ReferenceError', message: 'missing var' },
      }), 'utf8')
    }
    return { exitCode: 1, signal: null, stdout: '', stderr: '' }
  }
  await expect(runtime.exec(first, { script: 'missingVar' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
    message: 'Ego script failed (ReferenceError): missing var',
  })

  // Result status ok without explicit ownership defaults state label to agent.
  fake.beforeRun = async (_args, _signal, stdin) => {
    const match = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    if (match?.[1] !== undefined) {
      await writeFile(JSON.parse(match[1]) as string, JSON.stringify({
        status: 'ok',
        spaceId: 1,
        closed: false,
        pages: [],
        screenshots: [],
      }), 'utf8')
    }
    return { exitCode: 0, signal: null, stdout: '', stderr: '' }
  }
  const omittedOwnership = await runtime.exec(first, { script: 'console.log(0)' }, new AbortController().signal)
  expect(omittedOwnership.content[0]).toEqual({ type: 'text', text: '[ego space #1 | agent | pages: none]' })

  // Invalid JSON in result file.
  fake.beforeRun = async (_args, _signal, stdin) => {
    const match = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    if (match?.[1] !== undefined) await writeFile(JSON.parse(match[1]) as string, '{not-json', 'utf8')
    return { exitCode: 0, signal: null, stdout: '', stderr: '' }
  }
  await expect(runtime.exec(first, { script: 'console.log(3)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Schema-invalid JSON in result file.
  fake.beforeRun = async (_args, _signal, stdin) => {
    const match = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    if (match?.[1] !== undefined) await writeFile(JSON.parse(match[1]) as string, '{"status":"unknown"}', 'utf8')
    return { exitCode: 0, signal: null, stdout: '', stderr: '' }
  }
  await expect(runtime.exec(first, { script: 'console.log(4)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Result status ok but process exited non-zero.
  fake.beforeRun = undefined
  fake.afterRun = (_args, outcome) => ({ ...outcome, exitCode: 1 })
  await expect(runtime.exec(first, { script: 'console.log(5)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROCESS_FAILED',
  })
  fake.afterRun = undefined

  // Invalid screenshot filename (path traversal).
  fake.beforeRun = async (_args, _signal, stdin) => {
    const match = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    if (match?.[1] !== undefined) {
      await writeFile(JSON.parse(match[1]) as string, JSON.stringify({
        status: 'ok',
        spaceId: 1,
        closed: false,
        pages: [],
        screenshots: [{ file: '../escape.png' }],
      }), 'utf8')
    }
    return { exitCode: 0, signal: null, stdout: '', stderr: '' }
  }
  await expect(runtime.exec(first, { script: 'console.log(6)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Empty screenshot file.
  fake.beforeRun = async (_args, _signal, stdin) => {
    const resMatch = /const __resultPath = ("[^"]+")/.exec(stdin ?? '')
    const dirMatch = /const __screenshotDir = ("[^"]+")/.exec(stdin ?? '')
    if (resMatch?.[1] !== undefined && dirMatch?.[1] !== undefined) {
      await writeFile(`${JSON.parse(dirMatch[1]) as string}/empty.png`, Buffer.alloc(0))
      await writeFile(JSON.parse(resMatch[1]) as string, JSON.stringify({
        status: 'ok',
        spaceId: 1,
        closed: false,
        pages: [],
        screenshots: [{ file: 'empty.png' }],
      }), 'utf8')
    }
    return { exitCode: 0, signal: null, stdout: '', stderr: '' }
  }
  await expect(runtime.exec(first, { script: 'console.log(7)' }, new AbortController().signal)).rejects.toMatchObject({
    code: 'EGO_PROTOCOL_ERROR',
  })

  // Close failure during dispose propagates error.
  fake.beforeRun = () => ({ exitCode: 0, signal: null, stdout: '', stderr: '' })
  await expect(runtime.dispose()).rejects.toThrow('browser cleanup failed')
})
