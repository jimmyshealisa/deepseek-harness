/**
 * Shell-free host runner for the `ego-browser` CLI with scrubbed environment,
 * orthogonal outcome reporting, and UTF-8 byte-bounded output helpers.
 * @module
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { EgoBrowserError } from './errors.ts'

/** Default macOS helper binary bundled inside Ego Lite.app. */
export const MACOS_EGO_LITE_CLI =
  '/Applications/ego lite.app/Contents/Frameworks/ego Framework.framework/Versions/Current/Helpers/ego-browser'

/** Ego Lite's launcher can exit 0 while reporting a non-zero inner Node exit code. */
const INNER_FAILURE_PATTERN = /ego's nodejs process exited with code\s+([1-9]\d*)/u

/** Completed CLI invocation that reached process exit without timeout, overflow, or cancellation. */
export interface EgoCliOutcome {
  /** Process exit code, or null when terminated by signal. */
  readonly exitCode: number | null
  /** Terminating signal name, or null on normal exit. */
  readonly signal: string | null
  /** Captured UTF-8 standard output. */
  readonly stdout: string
  /** Captured UTF-8 standard error. */
  readonly stderr: string
}

/** Options controlling how the host executes `ego-browser`. */
export interface EgoCliRunnerOptions {
  /** Resolved executable path or PATH command name. */
  readonly executable: string
  /** Maximum captured bytes per output stream. */
  readonly maxOutputBytes: number
}

/** Host CLI execution boundary injectable in unit tests. */
export interface EgoCliRunner {
  /**
   * Run `ego-browser` with literal argv, optional UTF-8 stdin, and bounded runtime.
   * @param args - literal CLI arguments without shell interpolation.
   * @param signal - cancellation signal terminating the child process.
   * @param timeoutMs - deadline in milliseconds for this invocation.
   * @param stdin - optional UTF-8 script written to standard input.
   * @returns completed process exit code, signal, stdout, and stderr.
   */
  run(args: readonly [string, ...string[]], signal: AbortSignal, timeoutMs: number, stdin?: string): Promise<EgoCliOutcome>
}

/**
 * Resolve the host `ego-browser` command from explicit config or platform defaults.
 * An explicit path is kept verbatim; omitted paths prefer the bundled macOS helper when installed.
 * @param configured - explicit command or path from plugin config, when supplied.
 * @param platform - host operating system platform.
 * @param pathExists - filesystem presence predicate for the macOS app bundle helper.
 * @returns executable name or absolute host path.
 */
export function resolveEgoExecutable(
  configured: string | undefined,
  platform: NodeJS.Platform = process.platform,
  pathExists: (path: string) => boolean = existsSync,
): string {
  if (configured !== undefined) return configured
  if (platform === 'darwin' && pathExists(MACOS_EGO_LITE_CLI)) return MACOS_EGO_LITE_CLI
  return 'ego-browser'
}

/**
 * Truncate UTF-8 text to at most `maxBytes` bytes without splitting Unicode code points.
 * Appends a truncation notice whenever space allows while preserving the exact byte ceiling.
 * @param text - complete assembled text before bounding.
 * @param maxBytes - positive maximum UTF-8 byte length of the returned text.
 * @returns bounded text and whether bytes were omitted.
 */
export function boundUtf8Text(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  const notice = `\n[output truncated to ${maxBytes} bytes]`
  const noticeBytes = Buffer.byteLength(notice, 'utf8')
  if (noticeBytes >= maxBytes) {
    return { text: sliceUtf8Prefix(text, maxBytes), truncated: true }
  }
  return { text: `${sliceUtf8Prefix(text, maxBytes - noticeBytes)}${notice}`, truncated: true }
}

/** Slice the longest valid UTF-8 prefix of `text` fitting within `byteBudget` bytes. */
function sliceUtf8Prefix(text: string, byteBudget: number): string {
  let used = 0
  let end = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > byteBudget) break
    used += size
    end += ch.length
  }
  return text.slice(0, end)
}

/**
 * Create a shell-free host runner for `ego-browser`.
 * Children inherit the credential-scrubbed parent environment so harness secrets and `DSH_*` variables never leak.
 * Native `child_process.spawn` with `shell: false` avoids Windows shell fallbacks so missing executables fail with `ENOENT`.
 * @param options - resolved executable and per-stream output byte ceiling.
 * @returns runner implementing {@link EgoCliRunner}.
 */
export function createEgoCliRunner(options: EgoCliRunnerOptions): EgoCliRunner {
  return {
    run(args, signal, timeoutMs, stdin) {
      if (signal.aborted) {
        return Promise.reject(new EgoBrowserError('EGO_CANCELED', 'ego-browser invocation was canceled before start', {
          cause: signal.reason,
        }))
      }
      const subcommand = args[0]
      return new Promise<EgoCliOutcome>((resolve, reject) => {
        const child = spawn(options.executable, [...args], {
          env: scrubbedParentEnv(),
          shell: false,
          windowsHide: true,
          stdio: 'pipe',
        })
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let canceled = false
        let timedOut = false
        let outputOverflow = false
        let spawnError: Error | undefined

        const killChild = (): void => {
          child.kill()
        }
        const onAbort = (): void => {
          canceled = true
          killChild()
        }
        const stopStreams = (): void => {
          child.stdout.removeAllListeners('data')
          child.stderr.removeAllListeners('data')
        }
        signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => {
          timedOut = true
          killChild()
        }, timeoutMs)

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.length
          if (stdoutBytes > options.maxOutputBytes) {
            outputOverflow = true
            stopStreams()
            killChild()
            return
          }
          stdoutChunks.push(chunk)
        })
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBytes += chunk.length
          if (stderrBytes > options.maxOutputBytes) {
            outputOverflow = true
            stopStreams()
            killChild()
            return
          }
          stderrChunks.push(chunk)
        })

        /* v8 ignore next -- Early child exit before stdin drains can emit EPIPE; close settles the real failure. */
        child.stdin.on('error', () => {})
        if (stdin === undefined) child.stdin.end()
        else child.stdin.end(stdin, 'utf8')

        child.once('error', (error) => {
          spawnError = error
        })

        child.once('close', (exitCode, exitSignal) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          const stdout = Buffer.concat(stdoutChunks).toString('utf8')
          const stderr = Buffer.concat(stderrChunks).toString('utf8')

          if (spawnError !== undefined) {
            reject(new EgoBrowserError(
              'EGO_CLI_UNAVAILABLE',
              `ego-browser executable ${JSON.stringify(options.executable)} could not start: ${spawnError.message}. Install Ego Lite from https://lite.ego.app and complete onboarding, or configure executablePath.`,
              { cause: spawnError },
            ))
            return
          }
          if (canceled) {
            reject(new EgoBrowserError('EGO_CANCELED', `ego-browser ${subcommand} was canceled`, {
              details: { exitCode, signal: exitSignal, stdout, stderr },
              cause: signal.reason,
            }))
            return
          }
          if (timedOut) {
            reject(new EgoBrowserError('EGO_EXECUTION_TIMEOUT', `ego-browser ${subcommand} timed out after ${timeoutMs}ms`, {
              details: { timedOut: true, exitCode, signal: exitSignal, stdout, stderr },
            }))
            return
          }
          if (outputOverflow) {
            reject(new EgoBrowserError(
              'EGO_OUTPUT_LIMIT',
              `ego-browser ${subcommand} output exceeded ${options.maxOutputBytes} bytes`,
              { details: { exitCode, signal: exitSignal, stdout, stderr } },
            ))
            return
          }
          if (exitCode === 0) {
            const innerFailure = INNER_FAILURE_PATTERN.exec(`${stdout}\n${stderr}`)
            if (innerFailure !== null) {
              reject(new EgoBrowserError(
                'EGO_PROCESS_FAILED',
                `ego-browser ${subcommand} reported an inner Node failure (exit code ${innerFailure[1]}) while exiting 0`,
                { details: { exitCode: Number(innerFailure[1]), signal: null, stdout, stderr } },
              ))
              return
            }
          }
          resolve({ exitCode, signal: exitSignal, stdout, stderr })
        })
      })
    },
  }
}
