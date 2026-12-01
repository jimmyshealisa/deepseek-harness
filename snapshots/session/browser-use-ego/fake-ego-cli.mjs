/** Deterministic local ego-browser CLI fixture for keyless session snapshot replay. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { format } from 'node:util'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC'

const stateFlagIndex = process.argv.indexOf('--state')
const stateFile = stateFlagIndex >= 0 ? process.argv[stateFlagIndex + 1] : undefined
const subcommand = process.argv[stateFlagIndex >= 0 ? stateFlagIndex + 2 : 2]

if (!stateFile) {
  process.stderr.write('Missing --state path\n')
  process.exit(2)
}

function loadState() {
  if (!existsSync(stateFile)) return { nextSpaceId: 1, spaces: [] }
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}

function saveState(state) {
  writeFileSync(stateFile, JSON.stringify(state))
}

if (subcommand === 'skill') {
  process.stdout.write('Ego Browser Fixture Skill Guide\n[ego-browser:skill] end of guide\n')
  process.exit(0)
}

if (subcommand !== 'nodejs') {
  process.stderr.write(`Unknown subcommand: ${String(subcommand)}\n`)
  process.exit(2)
}

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const script = Buffer.concat(chunks).toString('utf8')
const state = loadState()

function makePageHandle(space, tab) {
  return {
    get label() { return tab.label },
    spaceId: space.id,
    openedBy: tab.openedBy,
    async url() { return tab.url },
    async title() { return tab.title },
    async goto(url) {
      tab.url = url
      tab.title = `Title for ${url}`
    },
    async snapshot() { return `[@1] heading ${JSON.stringify(tab.title)}` },
    async screenshot(options = {}) {
      if (!options.path) throw new Error('Fake screenshot requires a path')
      await mkdir(dirname(options.path), { recursive: true })
      await writeFile(options.path, Buffer.from(PNG_1X1_BASE64, 'base64'))
      return options.path
    },
  }
}

function makeSpaceHandle(space) {
  return {
    spaceId: space.id,
    name: space.name,
    get ownership() { return space.ownership },
    async pages() {
      return space.tabs.filter(tab => tab.label !== undefined).map(tab => makePageHandle(space, tab))
    },
    async handOff() { space.ownership = 'agentDelegatedToUser' },
    async finish() {
      const idx = state.spaces.findIndex(item => item.id === space.id)
      if (idx >= 0) state.spaces.splice(idx, 1)
      return { spaceId: space.id, closedSpace: true, preservedUnmanagedCount: 0 }
    },
  }
}

const helpers = {
  async taskSpace(nameOrId) {
    if (typeof nameOrId === 'number') {
      const existing = state.spaces.find(item => item.id === nameOrId)
      if (!existing) throw new Error(`Task space not found: ${nameOrId}`)
      return makeSpaceHandle(existing)
    }
    const existing = state.spaces.find(item => item.name === nameOrId)
    if (existing) return makeSpaceHandle(existing)
    const space = {
      id: state.nextSpaceId++,
      name: nameOrId,
      ownership: 'agent',
      tabs: [{ label: 'p1', url: 'about:blank', title: 'New Tab', openedBy: 'agent' }],
    }
    state.spaces.push(space)
    return makeSpaceHandle(space)
  },
  async listTaskSpaces() {
    return state.spaces.map(space => ({
      id: space.id,
      taskId: space.name,
      name: space.name,
      ownership: space.ownership,
    }))
  },
  async takeOverTaskSpace(id) {
    const found = state.spaces.find(item => item.id === id)
    if (!found) throw new Error(`Task space ${id} not found`)
    found.ownership = 'agent'
    return makeSpaceHandle(found)
  },
  async claimTaskSpace(id) {
    const found = state.spaces.find(item => item.id === id)
    if (!found) throw new Error(`Task space ${id} not found`)
    found.ownership = 'agent'
    return makeSpaceHandle(found)
  },
  help(topic) {
    return `Fixture help for ${String(topic ?? 'index')}`
  },
}

const scriptConsole = {
  log: (...args) => { process.stdout.write(`${format(...args)}\n`) },
  info: (...args) => { process.stdout.write(`${format(...args)}\n`) },
  warn: (...args) => { process.stderr.write(`${format(...args)}\n`) },
  error: (...args) => { process.stderr.write(`${format(...args)}\n`) },
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
try {
  const fn = new AsyncFunction(
    'taskSpace', 'listTaskSpaces', 'takeOverTaskSpace', 'claimTaskSpace', 'help', 'console', 'cliLog',
    script,
  )
  await fn(
    helpers.taskSpace,
    helpers.listTaskSpaces,
    helpers.takeOverTaskSpace,
    helpers.claimTaskSpace,
    helpers.help,
    scriptConsole,
    scriptConsole.log,
  )
  saveState(state)
} catch (error) {
  saveState(state)
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
}
