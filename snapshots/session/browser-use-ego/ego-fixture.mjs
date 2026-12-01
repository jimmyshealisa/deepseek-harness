/** External ego-browser CLI fixture around the real provider, runner, and Session lifecycle. */
import childProcess from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'browser-use-ego-fixture'
export const inject = ['browserUse', 'agents', 'tools', 'systemPrompt']

const FAKE_EGO_CLI = 'dsh-snapshot-fake-ego-cli'
const fakeCliPath = fileURLToPath(new URL('./fake-ego-cli.mjs', import.meta.url))

/**
 * Redirect only the snapshot sentinel executable to the deterministic local CLI fixture.
 * @param {string} stateFile - Isolated JSON state file owned by this plugin activation.
 * @returns {() => void} Disposer restoring `node:child_process.spawn`.
 */
export function installEgoFixtureHooks(stateFile) {
  const nativeSpawn = childProcess.spawn
  childProcess.spawn = function spawnWithEgoFixture(command, args, options) {
    if (command !== FAKE_EGO_CLI) {
      return nativeSpawn.call(this, command, args, options)
    }
    const forwardedArgs = Array.isArray(args) ? args : []
    return nativeSpawn.call(this, process.execPath, [fakeCliPath, '--state', stateFile, ...forwardedArgs], options)
  }
  syncBuiltinESMExports()
  return () => {
    childProcess.spawn = nativeSpawn
    syncBuiltinESMExports()
  }
}

/**
 * Mount the real Ego Lite browser provider wired to the deterministic local CLI fixture.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Snapshot profile Cordis context.
 */
export async function apply(ctx) {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-ego-snapshot-'))
  const stateFile = join(stateDir, 'state.json')
  ctx.effect(() => {
    const restoreSpawn = installEgoFixtureHooks(stateFile)
    return () => {
      restoreSpawn()
      rmSync(stateDir, { recursive: true, force: true })
    }
  }, 'browser-use-ego-fixture.spawn')
  const provider = await import('@deepseek-ai/dsh-experimental-browser-use-ego')
  await ctx.plugin(provider, { executablePath: FAKE_EGO_CLI })
}
