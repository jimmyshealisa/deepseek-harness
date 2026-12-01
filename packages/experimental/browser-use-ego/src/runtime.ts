/**
 * Per-Session Ego Lite Task Space ownership, serialized script execution, screenshot admission,
 * and quiescent teardown for `@deepseek-ai/dsh-experimental-browser-use-ego`.
 * @module
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionResources } from '@deepseek-ai/dsh-experimental-browser-use-runtime'
import { z } from 'zod'
import { EgoBrowserError } from './errors.ts'
import { boundUtf8Text, createEgoCliRunner } from './runner.ts'
import type { EgoCliOutcome, EgoCliRunner } from './runner.ts'
import {
  buildCloseSpaceScript,
  buildExecScript,
  buildOpenSpaceScript,
  buildTopicHelpScript,
  closeSpaceResultSchema,
  execResultSchema,
  openSpaceResultSchema,
} from './scripts.ts'
import type { ExecResult, OpenSpaceResult } from './scripts.ts'

/** Resolved plugin settings passed into {@link EgoBrowserRuntime}. */
export interface ResolvedEgoConfig {
  /** Resolved executable path or PATH command name. */
  readonly executable: string
  /** Optional Ego Lite profile id selected when creating a Task Space. */
  readonly profileId?: string
  /** Display-name prefix for Session-owned Task Spaces. */
  readonly spaceNamePrefix: string
  /** Whether Session or provider disposal closes owned Task Spaces. */
  readonly closeSpaceOnDispose: boolean
  /** Deadline in milliseconds for script and guide invocations. */
  readonly operationTimeoutMs: number
  /** Deadline in milliseconds for closing an owned Task Space during teardown. */
  readonly shutdownGraceMs: number
  /** Maximum captured bytes per stream and per assembled text result. */
  readonly maxOutputBytes: number
  /** Maximum screenshots admitted from one `ego_exec` call. */
  readonly maxScreenshotsPerCall: number
}

/** Validated tool input schemas shared between JSON Schema export and runtime execution. */
export const egoToolInputs = {
  exec: z.object({
    script: z.string()
      .refine(value => value.trim().length > 0, 'script must not be empty')
      .describe('JavaScript snippet with top-level await. Pre-binds task, page, attachScreenshot(targetPage?, options?), console, and ego-browser helpers.'),
    takeOver: z.boolean()
      .default(false)
      .describe('Resume control after task.handOff() once the user confirms manual steps are complete.'),
    claim: z.boolean()
      .default(false)
      .describe('Reclaim the Task Space if it became user-owned.'),
  }).strict(),
  guide: z.object({
    topic: z.string()
      .refine(value => value.trim().length > 0, 'topic must not be blank')
      .optional()
      .describe('Optional ego-browser help topic, such as "page", "taskSpace", or "snapshot". Omit to read the full skill guide.'),
  }).strict(),
}

/** Validated `ego_exec` arguments. */
export type EgoExecInput = z.infer<typeof egoToolInputs.exec>
/** Validated `ego_guide` arguments. */
export type EgoGuideInput = z.infer<typeof egoToolInputs.guide>

/** Raw MCP-shaped tool result passed through `createMcpToolDefinition`. */
export interface EgoMcpContentResult {
  /** Ordered text and PNG image blocks. */
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' }>
}

interface EgoSpaceSession {
  spaceId: number | undefined
  spaceName: string
  activeCall: Promise<void> | undefined
}

/**
 * Owns per-Session Ego Lite Task Spaces, executes multi-step JS scripts sequentially per Session,
 * admits captured screenshots as PNG image blocks, and drains every active CLI process on disposal.
 */
export class EgoBrowserRuntime {
  private readonly runner: EgoCliRunner
  private readonly resources: SessionResources<EgoSpaceSession>
  private readonly guideController = new AbortController()
  private readonly activeGuides = new Set<Promise<void>>()
  private disposing: Promise<void> | undefined

  /**
   * @param ctx - plugin context providing logging and live Agent ownership checks.
   * @param config - resolved executable, timeout, byte, and cleanup settings.
   * @param runner - optional injected CLI runner for deterministic tests.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedEgoConfig,
    runner?: EgoCliRunner,
  ) {
    this.runner = runner ?? createEgoCliRunner({
      executable: config.executable,
      maxOutputBytes: config.maxOutputBytes,
    })
    this.resources = new SessionResources<EgoSpaceSession>(ctx, {
      label: 'ego',
      // Ego Lite isolates concurrent agents into separate Task Spaces within one browser.
      exclusive: false,
      open: async (agent, signal) => {
        const opened = await this.openSpace(agent.id, signal)
        if (signal.aborted) {
          await this.rollbackOpenedSpace(opened.spaceId)
          throw new EgoBrowserError('EGO_CANCELED', 'Ego Task Space creation was canceled during teardown', {
            details: { spaceId: opened.spaceId },
            cause: signal.reason,
          })
        }
        const session: EgoSpaceSession = { spaceId: opened.spaceId, spaceName: opened.name, activeCall: undefined }
        return {
          value: session,
          close: async () => {
            await session.activeCall
            if (!this.config.closeSpaceOnDispose || session.spaceId === undefined) return
            const closingId = session.spaceId
            await this.closeSpace(closingId)
            session.spaceId = undefined
          },
        }
      },
    })
  }

  /**
   * Execute one JavaScript automation script in `agent`'s isolated Ego Task Space.
   * Lazily creates the Task Space on first use or after a prior script closed it.
   * @param agent - exact live Agent owning the Task Space.
   * @param rawArgs - untrusted tool JSON arguments validated against {@link egoToolInputs.exec}.
   * @param signal - cancellation for this tool call.
   * @returns MCP-shaped result containing bounded text output and captured PNG screenshots.
   */
  async exec(agent: Agent, rawArgs: unknown, signal: AbortSignal): Promise<EgoMcpContentResult> {
    const args = egoToolInputs.exec.parse(rawArgs)
    return this.resources.run(agent, signal, async (session, activeSignal) => {
      const runCall = (async (): Promise<EgoMcpContentResult> => {
        if (session.spaceId === undefined) {
          const reopened = await this.openSpace(agent.id, activeSignal)
          if (activeSignal.aborted) {
            await this.rollbackOpenedSpace(reopened.spaceId)
            throw new EgoBrowserError('EGO_CANCELED', 'Ego Task Space reopening was canceled', {
              details: { spaceId: reopened.spaceId },
              cause: activeSignal.reason,
            })
          }
          session.spaceId = reopened.spaceId
          session.spaceName = reopened.name
        }
        const spaceId = session.spaceId
        return withPrivateTempDir(async (callDir) => {
          const resultPath = join(callDir, 'result.json')
          const scriptSource = buildExecScript({
            spaceId,
            script: args.script,
            takeOver: args.takeOver,
            claim: args.claim,
            resultPath,
            screenshotDir: callDir,
            maxScreenshots: this.config.maxScreenshotsPerCall,
          })
          const outcome = await this.runner.run(['nodejs'], activeSignal, this.config.operationTimeoutMs, scriptSource)
          const parsed = await readOptionalJson(resultPath, execResultSchema, 'ego_exec')
          if (parsed === undefined) {
            if (outcome.exitCode !== 0) {
              throw processFailure('nodejs', outcome, spaceId)
            }
            throw new EgoBrowserError(
              'EGO_PROTOCOL_ERROR',
              'ego-browser nodejs exited without writing execution metadata.',
              { details: { spaceId, exitCode: outcome.exitCode, signal: outcome.signal, stdout: outcome.stdout, stderr: outcome.stderr } },
            )
          }
          return this.materializeExecResult(session, parsed, outcome, callDir)
        })
      })()
      session.activeCall = runCall.then(() => {}, () => {})
      try {
        return await runCall
      } finally {
        session.activeCall = undefined
      }
    })
  }

  /**
   * Read the installed Ego Lite usage guide (`ego-browser skill`) or topic help (`help(topic)`).
   * Does not open or modify any browser Task Space.
   * @param rawArgs - untrusted tool JSON arguments validated against {@link egoToolInputs.guide}.
   * @param signal - cancellation for this tool call.
   * @returns MCP-shaped text result bounded by `maxOutputBytes`.
   */
  async guide(rawArgs: unknown, signal: AbortSignal): Promise<EgoMcpContentResult> {
    if (this.disposing !== undefined) {
      throw new EgoBrowserError('EGO_CANCELED', 'Ego browser provider is shutting down')
    }
    const args = egoToolInputs.guide.parse(rawArgs)
    const combined = AbortSignal.any([signal, this.guideController.signal])
    const work = (async (): Promise<EgoMcpContentResult> => {
      const subcommand = args.topic === undefined ? 'skill' : 'nodejs'
      const outcome = await this.runner.run(
        [subcommand],
        combined,
        this.config.operationTimeoutMs,
        args.topic === undefined ? undefined : buildTopicHelpScript(args.topic),
      )
      if (outcome.exitCode !== 0) {
        throw processFailure(subcommand, outcome)
      }
      const rawText = [outcome.stdout.trimEnd(), outcome.stderr.trimEnd()].filter(Boolean).join('\n')
      const bounded = boundUtf8Text(rawText || '(ego-browser returned empty guide output)', this.config.maxOutputBytes)
      return { content: [{ type: 'text', text: bounded.text }] }
    })()
    const tracked = work.then(() => {}, () => {})
    this.activeGuides.add(tracked)
    try {
      return await work
    } finally {
      this.activeGuides.delete(tracked)
    }
  }

  /**
   * Stop new work, cancel active guide invocations, close owned Task Spaces, and await quiescence.
   * Rejects when any owned Task Space cleanup fails so the caller retains provider registration.
   * @returns shared disposal promise.
   */
  dispose(): Promise<void> {
    return this.disposing ??= (async () => {
      this.guideController.abort(new EgoBrowserError('EGO_CANCELED', 'Ego browser provider is shutting down'))
      const [resourceOutcome] = await Promise.allSettled([
        this.resources.dispose(),
        ...this.activeGuides,
      ])
      if (resourceOutcome.status === 'rejected') throw resourceOutcome.reason
    })()
  }

  private async openSpace(sessionId: string, signal: AbortSignal): Promise<OpenSpaceResult> {
    const spaceName = formatSpaceName(this.config.spaceNamePrefix, sessionId)
    return withPrivateTempDir(async (callDir) => {
      const resultPath = join(callDir, 'open.json')
      const script = buildOpenSpaceScript({
        spaceName,
        ...this.config.profileId === undefined ? {} : { profileId: this.config.profileId },
        resultPath,
      })
      const outcome = await this.runner.run(['nodejs'], signal, this.config.operationTimeoutMs, script)
      if (outcome.exitCode !== 0) {
        throw processFailure('nodejs', outcome)
      }
      const parsed = await readOptionalJson(resultPath, openSpaceResultSchema, 'openSpace')
      if (parsed === undefined) {
        throw new EgoBrowserError(
          'EGO_PROTOCOL_ERROR',
          'ego-browser nodejs exited without reporting the created Task Space.',
          { details: { exitCode: outcome.exitCode, signal: outcome.signal, stdout: outcome.stdout, stderr: outcome.stderr } },
        )
      }
      return parsed
    })
  }

  private async closeSpace(spaceId: number): Promise<void> {
    await withPrivateTempDir(async (callDir) => {
      const resultPath = join(callDir, 'close.json')
      const script = buildCloseSpaceScript({ spaceId, resultPath })
      const controller = new AbortController()
      const outcome = await this.runner.run(['nodejs'], controller.signal, this.config.shutdownGraceMs, script)
      if (outcome.exitCode !== 0) {
        throw processFailure('nodejs', outcome, spaceId)
      }
      const parsed = await readOptionalJson(resultPath, closeSpaceResultSchema, 'closeSpace')
      if (parsed === undefined) {
        throw new EgoBrowserError(
          'EGO_PROTOCOL_ERROR',
          `ego-browser nodejs exited without confirming closure of Task Space #${spaceId}.`,
          { details: { spaceId, exitCode: outcome.exitCode, signal: outcome.signal, stdout: outcome.stdout, stderr: outcome.stderr } },
        )
      }
      if (parsed.status === 'skipped_user_in_control') {
        this.ctx.logger.warn(`ego: left Task Space #${spaceId} open during teardown because the user currently holds control`)
      }
    })
  }

  private async rollbackOpenedSpace(spaceId: number): Promise<void> {
    try {
      await this.closeSpace(spaceId)
    } catch (error: unknown) {
      this.ctx.logger.warn(`ego: rollback cleanup for Task Space #${spaceId} failed: ${String(error)}`)
    }
  }

  private async materializeExecResult(
    session: EgoSpaceSession,
    parsed: ExecResult,
    outcome: EgoCliOutcome,
    callDir: string,
  ): Promise<EgoMcpContentResult> {
    if (parsed.status === 'space_closed') {
      session.spaceId = undefined
      throw new EgoBrowserError(
        'EGO_SPACE_CLOSED',
        `Ego Task Space #${parsed.spaceId} was closed externally. Call ego_exec again to open a fresh Task Space and inspect current page state.`,
        { details: { spaceId: parsed.spaceId } },
      )
    }
    if (parsed.status === 'user_in_control') {
      throw new EgoBrowserError(
        'EGO_USER_IN_CONTROL',
        `Ego Task Space #${parsed.spaceId} is currently under user control (${parsed.ownership}). Wait for the user to finish, then call ego_exec with takeOver: true.`,
        { details: { spaceId: parsed.spaceId } },
      )
    }
    if (parsed.status === 'user_owned') {
      throw new EgoBrowserError(
        'EGO_SPACE_USER_OWNED',
        `Ego Task Space #${parsed.spaceId} is currently user-owned (kept pages). Pass claim: true to reclaim it before operating.`,
        { details: { spaceId: parsed.spaceId } },
      )
    }
    if (parsed.status === 'script_error') {
      const codeSuffix = parsed.error.code === undefined ? '' : ` [${parsed.error.code}]`
      const outputTail = [outcome.stdout.trimEnd(), outcome.stderr.trimEnd()].filter(Boolean).join('\n')
      const detailText = outputTail ? `\n${outputTail}` : ''
      throw new EgoBrowserError(
        'EGO_PROCESS_FAILED',
        `Ego script failed (${parsed.error.name}${codeSuffix}): ${parsed.error.message}${detailText}`,
        {
          details: {
            spaceId: parsed.spaceId,
            exitCode: outcome.exitCode,
            signal: outcome.signal,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            ...parsed.error.code === undefined ? {} : { egoCode: parsed.error.code },
          },
        },
      )
    }
    if (outcome.exitCode !== 0) {
      throw processFailure('nodejs', outcome, parsed.spaceId)
    }
    if (parsed.closed) session.spaceId = undefined

    const images: Array<{ type: 'image'; data: string; mimeType: 'image/png' }> = []
    for (const shot of parsed.screenshots) {
      if (basename(shot.file) !== shot.file || shot.file.includes('/') || shot.file.includes('\\')) {
        throw new EgoBrowserError(
          'EGO_PROTOCOL_ERROR',
          `ego_exec reported an invalid screenshot filename: ${JSON.stringify(shot.file)}`,
          { details: { spaceId: parsed.spaceId } },
        )
      }
      const bytes = await readFile(join(callDir, shot.file))
      if (bytes.length === 0) {
        throw new EgoBrowserError(
          'EGO_PROTOCOL_ERROR',
          `ego_exec produced an empty screenshot file: ${shot.file}`,
          { details: { spaceId: parsed.spaceId } },
        )
      }
      images.push({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' })
    }

    const sections: string[] = []
    const stdoutText = outcome.stdout.trimEnd()
    if (stdoutText.length > 0) sections.push(stdoutText)
    if (parsed.returnValue !== undefined && parsed.returnValue.length > 0) {
      sections.push(`[return]\n${parsed.returnValue}`)
    }
    const stderrText = outcome.stderr.trimEnd()
    if (stderrText.length > 0) sections.push(`[stderr]\n${stderrText}`)
    const pageList = parsed.pages.length === 0
      ? 'none'
      : parsed.pages.map(page => `${page.label}: ${page.url}`).join(', ')
    const stateLabel = parsed.closed ? 'closed' : (parsed.ownership ?? 'agent')
    sections.push(`[ego space #${parsed.spaceId} | ${stateLabel} | pages: ${pageList}]`)
    const bounded = boundUtf8Text(sections.join('\n'), this.config.maxOutputBytes)
    return { content: [{ type: 'text', text: bounded.text }, ...images] }
  }
}

/** Allocate a private owner-only (0700) temp directory for one invocation and remove it on exit. */
async function withPrivateTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ego-'))
  try {
    await chmod(dir, 0o700)
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Read and validate a private host metadata file, returning undefined only when absent. */
async function readOptionalJson<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
): Promise<T | undefined> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    if (isEnoent(error)) return undefined
    throw new EgoBrowserError('EGO_PROTOCOL_ERROR', `${label}: failed to read host metadata file: ${String(error)}`, { cause: error })
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error: unknown) {
    throw new EgoBrowserError('EGO_PROTOCOL_ERROR', `${label}: host metadata file is not valid JSON`, { cause: error })
  }
  const validated = schema.safeParse(parsedJson)
  if (!validated.success) {
    throw new EgoBrowserError(
      'EGO_PROTOCOL_ERROR',
      `${label}: invalid host metadata (${validated.error.issues.map(issue => issue.message).join('; ')})`,
      { cause: validated.error },
    )
  }
  return validated.data
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/** Build a unique Ego Task Space display name for one live Agent activation. */
function formatSpaceName(prefix: string, sessionId: string): string {
  const safeId = sessionId.replaceAll(/[^A-Za-z0-9_-]/g, '-').slice(0, 24)
  const suffix = randomBytes(4).toString('hex')
  return `${prefix}-${safeId}-${suffix}`
}

/** Convert an unexpected non-zero exit or signal termination into an actionable error. */
function processFailure(subcommand: string, outcome: EgoCliOutcome, spaceId?: number): EgoBrowserError {
  const status = outcome.signal !== null
    ? `terminated by signal ${outcome.signal}`
    : `exited with code ${String(outcome.exitCode)}`
  const output = [outcome.stderr.trimEnd(), outcome.stdout.trimEnd()].filter(Boolean).join('\n')
  const suffix = output.length > 0 ? `:\n${output}` : ''
  return new EgoBrowserError('EGO_PROCESS_FAILED', `ego-browser ${subcommand} ${status}${suffix}`, {
    details: {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      ...spaceId === undefined ? {} : { spaceId },
    },
  })
}
