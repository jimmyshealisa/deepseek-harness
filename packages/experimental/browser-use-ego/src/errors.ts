/**
 * Structured error types for Ego Lite CLI execution and Task Space operations.
 * @module
 */

/** Stable machine-readable failure codes for Ego Lite browser operations. */
export type EgoBrowserErrorCode =
  | 'EGO_CLI_UNAVAILABLE'
  | 'EGO_EXECUTION_TIMEOUT'
  | 'EGO_OUTPUT_LIMIT'
  | 'EGO_PROCESS_FAILED'
  | 'EGO_SPACE_CLOSED'
  | 'EGO_USER_IN_CONTROL'
  | 'EGO_SPACE_USER_OWNED'
  | 'EGO_PROTOCOL_ERROR'
  | 'EGO_CANCELED'

/** Orthogonal process and Task Space details attached to an {@link EgoBrowserError}. */
export interface EgoBrowserErrorDetails {
  /** Process exit code when the CLI exited without signal termination. */
  readonly exitCode?: number | null
  /** Terminating signal name when the CLI ended by signal. */
  readonly signal?: string | null
  /** Whether the CLI invocation exceeded its timeout deadline. */
  readonly timedOut?: boolean
  /** Captured standard output, when available. */
  readonly stdout?: string
  /** Captured standard error, when available. */
  readonly stderr?: string
  /** Owned Ego Task Space numeric id, when known. */
  readonly spaceId?: number
  /** Upstream Ego Lite error code reported by the browser runtime. */
  readonly egoCode?: string
}

/** Structured failure carrying a stable code, actionable message, and optional cause. */
export class EgoBrowserError extends Error {
  /** Machine-readable failure classification. */
  readonly code: EgoBrowserErrorCode
  /** Orthogonal process or Task Space facts associated with the failure. */
  readonly details?: EgoBrowserErrorDetails

  /**
   * @param code - stable failure discriminant.
   * @param message - actionable diagnostic message.
   * @param options - optional structured details and underlying cause.
   */
  constructor(
    code: EgoBrowserErrorCode,
    message: string,
    options?: { details?: EgoBrowserErrorDetails; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'EgoBrowserError'
    this.code = code
    if (options?.details !== undefined) this.details = options.details
  }
}
