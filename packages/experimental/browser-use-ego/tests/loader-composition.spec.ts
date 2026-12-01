/** Real Loader and AgentLoop composition with cordis.yml, durable screenshots, and Session log verification. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader, { EntryTree } from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import LlmRuntime, { LlmAdapter, ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as Provider from '../src/index.ts'
import { createFakeEgoRunner, createFakeEgoState, PNG_1X1_BASE64 } from './fixtures/ego-runtime.ts'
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

class EgoCompositionModel extends LlmAdapter {
  mainRequests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text', 'image'] })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.mainRequests.push(options)
    if (this.mainRequests.length === 1) {
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId('guide-call'), name: 'ego_guide', arguments: '{}' },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (this.mainRequests.length === 2) {
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId('exec-call'),
          name: 'ego_exec',
          arguments: JSON.stringify({
            script: 'await page.goto("https://ego.example"); console.log(await page.snapshot()); await attachScreenshot();',
          }),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Inspected ego.example and captured its screenshot.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let ctx: Context | undefined
let root: string | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await ctx?.fiber.dispose()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  ctx = undefined
  root = undefined
})

it('loads ego tools from cordis.yml, logs results, admits durable screenshots, and closes Spaces on unload', async () => {
  const fake = hoisted.state = createFakeEgoState()
  root = await mkdtemp(join(tmpdir(), 'dsh-ego-composition-'))
  const modules: Record<string, object> = {
    '@deepseek-ai/dsh-llm': LlmRuntime,
    '@deepseek-ai/dsh-session': SessionStore,
    '@deepseek-ai/dsh-session-projection': SessionProjectionRegistry,
    '@deepseek-ai/dsh-system-prompt': SystemPrompt,
    '@deepseek-ai/dsh-tools': ToolRuntime,
    '@deepseek-ai/dsh-tool-registry-native': NativeToolRegistry,
    '@deepseek-ai/dsh-agent': AgentRegistry,
    '@deepseek-ai/dsh-agent-loop': AgentLoop,
    '@deepseek-ai/dsh-attachment-local': LocalAttachmentStore,
    '@deepseek-ai/dsh-browser-use': BrowserUseRegistry,
    '@deepseek-ai/dsh-experimental-browser-use-ego': Provider,
  }
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, Object.keys(modules).flatMap(pluginName => [
    `- name: '${pluginName}'`,
    ...pluginName === '@deepseek-ai/dsh-attachment-local' ? ['  config:', `    dshHome: ${JSON.stringify(root)}`] : [],
    ...pluginName === '@deepseek-ai/dsh-experimental-browser-use-ego'
      ? ['  config:', '    spaceNamePrefix: loader-test', '    maxScreenshotsPerCall: 2']
      : [],
  ]).join('\n') + '\n')

  const context = ctx = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  vi.spyOn(EntryTree.prototype, 'import').mockImplementation((specifier) => {
    if (specifier === 'cordis:include') return Include
    const mod = modules[specifier]
    if (mod === undefined) throw new Error(`Unexpected fixture module: ${specifier}`)
    return Promise.resolve(mod)
  })

  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  for (const entry of context.loader.entries()) await entry.fiber?.await()

  const model = new EgoCompositionModel()
  context.llm.registerAdapter(['fixture'], model)
  const agent = await context.agentLoop.create(SessionId('ego-loader'), { provider: 'fixture', model: 'vision' })
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Read the Ego guide, visit ego.example, and attach a screenshot.' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()

  expect(model.mainRequests).toHaveLength(3)
  expect(fake.spaces).toHaveLength(1)
  expect(fake.spaces[0]?.name).toMatch(/^loader-test-/)

  const events = agent.session.snapshotEvents()
  expect(events.some(event => event.type.startsWith('browser-use/'))).toBe(false)

  const guideResult = events.find(event => event.type === 'tool/result' && event.data.message.source.callId === 'guide-call')
  expect(JSON.stringify(guideResult)).toContain('[ego-browser:skill] end of guide')

  const execResult = events.find(event => event.type === 'tool/result' && event.data.message.source.callId === 'exec-call')
  if (execResult?.type !== 'tool/result') throw new Error('Missing ego_exec tool result')
  expect(JSON.stringify(execResult)).toContain('https://ego.example')
  const image = execResult.data.message.content.find(block => block.type === 'image')
  if (image?.type !== 'image') {
    throw new Error(`Missing durable screenshot attachment: ${JSON.stringify(execResult.data.message.content)}`)
  }
  const stored = await context.attachments.readImage(image.attachment)
  expect(Buffer.from(stored.data).toString('base64')).toBe(PNG_1X1_BASE64)
  expect(JSON.stringify(model.mainRequests.at(-1)?.messages)).toContain(JSON.stringify(image.attachment))
  expect(JSON.stringify(model.mainRequests.at(-1)?.messages)).not.toContain(PNG_1X1_BASE64)

  await context.fiber.dispose()
  ctx = undefined
  expect(fake.spaces).toEqual([])
})
