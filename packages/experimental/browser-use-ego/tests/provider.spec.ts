/** Cordis plugin registration, config validation, Agent gating, and HMR disposal quiescence. */

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { BrowserUseProviderName } from '@deepseek-ai/dsh-browser-use/types'
import { LlmAdapter, ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as Provider from '../src/index.ts'
import { createFakeEgoRunner, createFakeEgoState } from './fixtures/ego-runtime.ts'
import type { FakeEgoState } from './fixtures/ego-runtime.ts'

const hoisted = vi.hoisted(() => ({
  state: undefined as FakeEgoState | undefined,
}))

vi.mock('../src/runner.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/runner.ts')>()
  return {
    ...actual,
    createEgoCliRunner() {
      if (hoisted.state === undefined) throw new Error('Fake Ego state not initialized')
      return createFakeEgoRunner(hoisted.state)
    },
  }
})

class InertModel extends LlmAdapter {
  async * stream(): AsyncIterable<StreamChunk> {
    throw new Error('Unexpected model request')
  }
}

let ctx: Context
let first: Agent

beforeEach(async () => {
  hoisted.state = createFakeEgoState()
  ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(BrowserUseRegistry)
  ctx.llm.registerAdapter(['fixture'], new InertModel())
  const harness = await mountAgentLoopTestHarness(ctx)
  first = await harness.create(SessionId('ego-provider-first'), { provider: 'fixture', model: 'vision' })
})

afterEach(async () => {
  await ctx.fiber.dispose()
})

it('mounts with defaults, exposes ego_exec and ego_guide, and unregisters cleanly on dispose', async () => {
  const fiber = ctx.plugin(Provider)
  await fiber
  expect(ctx.browserUse.providerName).toBe('ego')
  expect(() => ctx.browserUse.register(brandString<BrowserUseProviderName>('other'))).toThrow('already registered')

  const schemas = ctx.tools.getAll()
  expect(schemas.map(schema => schema.name).sort()).toEqual(['ego_exec', 'ego_guide'])
  for (const schema of schemas) expect(schema.parameters).toMatchObject({ type: 'object' })

  const assembly = await ctx.systemPrompt.assemble({ scope: first })
  expect(assembly.sections.find(section => section.name === 'browser-use:ego')?.text).toContain(
    'Ego Lite browser tools operate websites inside an isolated Ego Lite Task Space',
  )

  const guide = await executeToolFixture(ctx, {
    agent: first,
    name: 'ego_guide',
    arguments: {},
    callId: ToolCallId('guide-1'),
    signal: new AbortController().signal,
  })
  expect(guide.isError).toBe(false)
  expect(JSON.stringify(guide.content)).toContain('[ego-browser:skill] end of guide')

  const exec = await executeToolFixture(ctx, {
    agent: first,
    name: 'ego_exec',
    arguments: { script: 'await page.goto("https://example.com"); console.log(await page.title())' },
    callId: ToolCallId('exec-1'),
    signal: new AbortController().signal,
  })
  expect(exec.isError).toBe(false)
  expect(JSON.stringify(exec.content)).toContain('Title for https://example.com')

  await fiber.dispose()
  expect(ctx.browserUse.providerName).toBeUndefined()
  expect(ctx.tools.getAll()).toEqual([])
  expect(hoisted.state?.spaces).toEqual([])
})

it('rejects calls without an exact live Agent while passing unrelated tools through', async () => {
  await ctx.plugin(Provider, { executablePath: '/opt/ego-browser', profileId: 'default', spaceNamePrefix: 'team' })
  const agentless = await executeToolFixture(ctx, {
    name: 'ego_exec',
    arguments: { script: 'console.log(1)' },
    callId: ToolCallId('agentless'),
    signal: new AbortController().signal,
  })
  expect(agentless.isError).toBe(true)
  expect(JSON.stringify(agentless.content)).toContain('exact live Agent')

  ctx.tools.register({
    name: 'unrelated',
    description: 'Unrelated tool.',
    parameters: { type: 'object' },
    output: { schema: { type: 'boolean' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => true,
  })
  const unrelated = await executeToolFixture(ctx, {
    agent: first,
    name: 'unrelated',
    arguments: {},
    callId: ToolCallId('unrelated'),
    signal: new AbortController().signal,
  })
  expect(unrelated.isError).toBe(false)
})

it.each([
  { executablePath: '   ' },
  { profileId: '' },
  { spaceNamePrefix: '  ' },
  { operationTimeoutMs: 0 },
  { operationTimeoutMs: 2 ** 31 },
  { shutdownGraceMs: 2 ** 31 },
  { maxOutputBytes: 0 },
  { maxScreenshotsPerCall: 0 },
] satisfies Provider.Config[])('rejects invalid configuration %j before registering', async (config) => {
  await expect(ctx.plugin(Provider, config)).rejects.toThrow()
  expect(ctx.browserUse.providerName).toBeUndefined()
  expect(ctx.tools.getAll()).toEqual([])
})

it('holds provider registration until active guide work and Space cleanup finish', async () => {
  const closeEntered: PromiseWithResolvers<void> = Promise.withResolvers()
  const releaseClose: PromiseWithResolvers<void> = Promise.withResolvers()
  const guideEntered: PromiseWithResolvers<void> = Promise.withResolvers()
  const releaseGuide: PromiseWithResolvers<void> = Promise.withResolvers()
  const state = hoisted.state!

  const fiber = ctx.plugin(Provider)
  await fiber
  await executeToolFixture(ctx, {
    agent: first,
    name: 'ego_exec',
    arguments: { script: 'await page.goto("https://active.example")' },
    callId: ToolCallId('init'),
    signal: new AbortController().signal,
  })

  state.beforeRun = async (args) => {
    if (args[0] === 'skill') {
      guideEntered.resolve()
      await releaseGuide.promise
      return undefined
    }
    closeEntered.resolve()
    await releaseClose.promise
    return undefined
  }

  const guidePromise = executeToolFixture(ctx, {
    agent: first,
    name: 'ego_guide',
    arguments: {},
    callId: ToolCallId('slow-guide'),
    signal: new AbortController().signal,
  })
  await guideEntered.promise

  const disposing = fiber.dispose()
  try {
    await closeEntered.promise
    expect(ctx.tools.getAll()).toEqual([])
    expect(ctx.browserUse.providerName).toBe('ego')
    expect(() => ctx.browserUse.register(brandString<BrowserUseProviderName>('second'))).toThrow('already registered')
  } finally {
    releaseGuide.resolve()
    releaseClose.resolve()
    await disposing
    await guidePromise
  }
  expect(ctx.browserUse.providerName).toBeUndefined()
  expect(state.spaces).toEqual([])
})

it('disposes a live AgentHandle cleanly while an ego_exec call is in flight', async () => {
  const entered: PromiseWithResolvers<void> = Promise.withResolvers()
  const stopped: PromiseWithResolvers<void> = Promise.withResolvers()
  const state = hoisted.state!
  let openDone = false
  state.beforeRun = async (args, signal) => {
    if (!openDone) {
      openDone = true
      return undefined
    }
    if (args[0] === 'nodejs' && !signal.aborted) {
      entered.resolve()
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
        void stopped.promise.then(resolve)
      })
      signal.throwIfAborted()
    }
    return undefined
  }

  class BlockedExecModel extends LlmAdapter {
    async * stream(): AsyncIterable<StreamChunk> {
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId('blocked-ego'),
          name: 'ego_exec',
          arguments: JSON.stringify({ script: 'await page.goto("https://slow.example")' }),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }

  ctx.llm.registerAdapter(['blocked'], new BlockedExecModel())
  await ctx.plugin(Provider)
  const owner = await ctx.agents.create({
    sessionId: SessionId('ego-agent-dispose'),
    agentOptions: { provider: 'blocked', model: 'vision' },
  })
  try {
    owner.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Open the slow page.' }],
      source: { kind: 'user' },
    }))
    await entered.promise
    state.beforeRun = undefined
    await owner.dispose()
    expect(state.spaces).toEqual([])
    expect(ctx.agents.get(owner.agent.id)).toBeUndefined()
  } finally {
    stopped.resolve()
    await owner.dispose()
  }
})
