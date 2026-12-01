/**
 * In-process stateful fake Ego Lite browser runtime that executes generated
 * `ego-browser nodejs` scripts against realistic TaskSpace/Page handles.
 */

import * as fsPromises from 'node:fs/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { EgoCliOutcome, EgoCliRunner } from '../../src/runner.ts'

/** Valid 1x1 PNG bytes accepted by DSH durable image admission. */
export const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC'

export const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, 'base64')

export interface FakeTab {
  label?: string
  url: string
  title: string
  openedBy: 'agent' | 'user' | 'unknown'
  snapshot: string
}

export interface FakeSpace {
  id: number
  name: string
  profileId?: string
  ownership: 'agent' | 'agentDelegatedToUser' | 'user'
  tabs: FakeTab[]
  nextPageNumber: number
  userTabIndex: number
}

type BeforeRunHook = (
  args: readonly string[],
  signal: AbortSignal,
  stdin?: string,
) => Promise<EgoCliOutcome | undefined> | EgoCliOutcome | undefined

type AfterRunHook = (
  args: readonly string[],
  outcome: EgoCliOutcome,
) => Promise<EgoCliOutcome> | EgoCliOutcome

export interface FakeEgoState {
  spaces: FakeSpace[]
  nextSpaceId: number
  guideText: string
  helpTopics: Record<string, string>
  calls: Array<{ args: readonly string[]; stdin?: string; timeoutMs: number }>
  beforeRun?: BeforeRunHook | undefined
  afterRun?: AfterRunHook | undefined
}

export function createFakeEgoState(): FakeEgoState {
  return {
    spaces: [],
    nextSpaceId: 1,
    guideText: '[ego-browser:skill] ego-browser usage guide v2.2.1\nUse taskSpace, page.goto, page.snapshot.\n[ego-browser:skill] end of guide v2.2.1\n',
    helpTopics: {
      'page.click': 'page.click(selector, options?) — click one actionable element.\n',
      profiles: 'profiles() — list Ego Lite browser profiles.\n',
    },
    calls: [],
  }
}

export function createFakeEgoRunner(state: FakeEgoState): EgoCliRunner {
  return {
    async run(args, signal, timeoutMs, stdin) {
      signal.throwIfAborted()
      state.calls.push({ args: [...args], ...stdin === undefined ? {} : { stdin }, timeoutMs })
      if (state.beforeRun !== undefined) {
        const override = await state.beforeRun(args, signal, stdin)
        if (override !== undefined) return override
      }
      let outcome: EgoCliOutcome
      if (args[0] === 'skill') {
        outcome = { exitCode: 0, signal: null, stdout: state.guideText, stderr: '' }
      } else if (args[0] === 'nodejs') {
        outcome = await runFakeNodejs(state, stdin ?? '', signal)
      } else {
        outcome = { exitCode: 2, signal: null, stdout: '', stderr: `Unknown command: ${args[0] ?? ''}\n` }
      }
      if (state.afterRun !== undefined) {
        return state.afterRun(args, outcome)
      }
      return outcome
    },
  }
}

function makePageHandle(space: FakeSpace, tab: FakeTab) {
  const handle = {
    get label() { return tab.label },
    spaceId: space.id,
    openedBy: tab.openedBy,
    async url() { return tab.url },
    async title() { return tab.title },
    async goto(nextUrl: string) {
      tab.url = nextUrl
      tab.title = `Title for ${nextUrl}`
    },
    async snapshot() { return tab.snapshot || `Page ${tab.url} (${tab.title})` },
    async screenshot(options: { path?: string; fullPage?: boolean; raw?: boolean } = {}) {
      if (options.path === undefined) throw new Error('Fake screenshot requires an absolute path')
      await mkdir(dirname(options.path), { recursive: true })
      await writeFile(options.path, PNG_1X1_BYTES)
      return options.path
    },
    async close() {
      const idx = space.tabs.indexOf(tab)
      if (idx >= 0) space.tabs.splice(idx, 1)
    },
  }
  return handle
}

function makeTaskHandle(state: FakeEgoState, space: FakeSpace) {
  return {
    spaceId: space.id,
    name: space.name,
    get ownership() { return space.ownership },
    page(label: string) {
      const tab = space.tabs.find(item => item.label === label)
      if (tab === undefined) throw new Error(`Unknown page label: ${label}`)
      return makePageHandle(space, tab)
    },
    async pages() {
      return space.tabs.filter(item => item.label !== undefined).map(item => makePageHandle(space, item))
    },
    async tabs() {
      return space.tabs.map((item, index) => ({
        ...item.label === undefined ? {} : { label: item.label },
        page: item,
        targetId: `target-${space.id}-${index + 1}`,
        title: item.title,
        url: item.url,
        active: index === space.userTabIndex,
        openedBy: item.openedBy,
      }))
    },
    async newPage() {
      const label = `p${space.nextPageNumber++}`
      const tab: FakeTab = { label, url: 'about:blank', title: '', openedBy: 'agent', snapshot: '' }
      space.tabs.push(tab)
      return makePageHandle(space, tab)
    },
    userPage() {
      const tab = space.tabs[space.userTabIndex]
      if (tab === undefined || tab.label === undefined) return undefined
      return makePageHandle(space, tab)
    },
    async adopt(tabRef: FakeTab, opts?: { as?: string }) {
      const tab = space.tabs.find(item => item === tabRef)
      if (tab === undefined) throw new Error('Tab not found for adopt')
      tab.label = opts?.as ?? `p${space.nextPageNumber++}`
      return makePageHandle(space, tab)
    },
    async handOff() {
      space.ownership = 'agentDelegatedToUser'
    },
    async finish(options: { keep: string[] | 'all' }) {
      if (options.keep === 'all') {
        space.ownership = 'user'
        for (const tab of space.tabs) delete tab.label
        return { spaceId: space.id, closedSpace: false, preservedUnmanagedCount: 0 }
      }
      if (options.keep.length > 0) {
        const kept = new Set(options.keep)
        space.tabs = space.tabs.filter(tab => (tab.label !== undefined && kept.has(tab.label)) || tab.openedBy === 'user')
        for (const tab of space.tabs) delete tab.label
        space.ownership = 'user'
        return { spaceId: space.id, closedSpace: false, preservedUnmanagedCount: 0 }
      }
      const unmanaged = space.tabs.filter(tab => tab.openedBy === 'user')
      if (unmanaged.length > 0) {
        space.tabs = unmanaged
        space.ownership = 'user'
        return { spaceId: space.id, closedSpace: false, preservedUnmanagedCount: unmanaged.length }
      }
      const idx = state.spaces.indexOf(space)
      if (idx >= 0) state.spaces.splice(idx, 1)
      return { spaceId: space.id, closedSpace: true, preservedUnmanagedCount: 0 }
    },
  }
}

async function runFakeNodejs(state: FakeEgoState, code: string, signal: AbortSignal): Promise<EgoCliOutcome> {
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const format = (args: unknown[]): string => args.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')
  const roundConsole = {
    log: (...args: unknown[]) => { stdoutChunks.push(`${format(args)}\n`) },
    info: (...args: unknown[]) => { stdoutChunks.push(`${format(args)}\n`) },
    warn: (...args: unknown[]) => { stdoutChunks.push(`[warn] ${format(args)}\n`) },
    error: (...args: unknown[]) => { stderrChunks.push(`[error] ${format(args)}\n`) },
  }
  const helpers = {
    __dshTestFsPromises: fsPromises,
    console: roundConsole,
    cliLog: (...args: unknown[]) => { stdoutChunks.push(`${format(args)}\n`) },
    help(topic?: string) {
      const text = topic === undefined
        ? 'Available helpers: taskSpace, listTaskSpaces, claimTaskSpace, takeOverTaskSpace.\n'
        : (state.helpTopics[topic] ?? `Unknown topic: ${topic}\n`)
      stdoutChunks.push(text)
      return text
    },
    async listTaskSpaces() {
      return state.spaces.map(space => ({
        id: space.id,
        taskId: space.name,
        name: space.name,
        ownership: space.ownership,
        ...space.profileId === undefined ? {} : { profileId: space.profileId },
      }))
    },
    async taskSpace(nameOrId: string | number, options: { profileId?: string } = {}) {
      if (typeof nameOrId === 'number') {
        const existing = state.spaces.find(space => space.id === nameOrId)
        if (existing === undefined) throw new Error(`task space not found: ${nameOrId}`)
        return makeTaskHandle(state, existing)
      }
      const existing = state.spaces.find(space => space.name === nameOrId)
      if (existing !== undefined) return makeTaskHandle(state, existing)
      const created: FakeSpace = {
        id: state.nextSpaceId++,
        name: nameOrId,
        ...options.profileId === undefined ? {} : { profileId: options.profileId },
        ownership: 'agent',
        tabs: [{ label: 'p1', url: 'about:blank', title: 'New Tab', openedBy: 'agent', snapshot: 'Blank page' }],
        nextPageNumber: 2,
        userTabIndex: 0,
      }
      state.spaces.push(created)
      return makeTaskHandle(state, created)
    },
    async takeOverTaskSpace(id: number) {
      const existing = state.spaces.find(space => space.id === id)
      if (existing === undefined) throw new Error(`task space not found: ${id}`)
      existing.ownership = 'agent'
      return makeTaskHandle(state, existing)
    },
    async claimTaskSpace(id: number) {
      const existing = state.spaces.find(space => space.id === id)
      if (existing === undefined) throw new Error(`task space not found: ${id}`)
      existing.ownership = 'agent'
      return makeTaskHandle(state, existing)
    },
  }
  type AsyncFunctionCtor = new (...args: string[]) => (...values: unknown[]) => Promise<unknown>
  const asyncProto = Object.getPrototypeOf(async function () {}) as { constructor: AsyncFunctionCtor }
  const AsyncFunction = asyncProto.constructor
  const names = Object.keys(helpers)
  const values = Object.values(helpers)
  try {
    signal.throwIfAborted()
    const executable = code.replaceAll('await import("node:fs/promises")', '__dshTestFsPromises')
    const fn = new AsyncFunction(...names, `"use strict";\n${executable}`)
    await fn(...values)
    return { exitCode: 0, signal: null, stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    stderrChunks.push(`${message}\n`)
    return { exitCode: 1, signal: null, stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') }
  }
}
