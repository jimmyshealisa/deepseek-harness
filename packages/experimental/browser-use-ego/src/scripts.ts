/**
 * JavaScript generators and file-boundary schemas for Ego Lite `ego-browser nodejs` invocations.
 * Host control metadata travels through private per-call files rather than stdout markers,
 * keeping model script output unpolluted and tamper-resistant.
 * @module
 */

import { z } from 'zod'

/** Normalized page summary written by host wrapper scripts. */
export const pageSummarySchema = z.object({
  label: z.string(),
  url: z.string(),
  title: z.string(),
}).strict()

/** One screenshot file written by `attachScreenshot()` into the private per-call directory. */
export const screenshotEntrySchema = z.object({
  file: z.string().min(1),
  label: z.string().optional(),
  url: z.string().optional(),
}).strict()

/** Structured result written after opening a new Session-owned Ego Task Space. */
export const openSpaceResultSchema = z.object({
  spaceId: z.number().int(),
  name: z.string(),
  ownership: z.string(),
  pages: z.array(pageSummarySchema),
}).strict()

/** Structured result written by the `ego_exec` wrapper script. */
export const execResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    spaceId: z.number().int(),
    ownership: z.string().optional(),
    closed: z.boolean(),
    pages: z.array(pageSummarySchema),
    screenshots: z.array(screenshotEntrySchema),
    returnValue: z.string().optional(),
  }).strict(),
  z.object({
    status: z.literal('space_closed'),
    spaceId: z.number().int(),
  }).strict(),
  z.object({
    status: z.literal('user_in_control'),
    spaceId: z.number().int(),
    ownership: z.string(),
  }).strict(),
  z.object({
    status: z.literal('user_owned'),
    spaceId: z.number().int(),
    ownership: z.string(),
  }).strict(),
  z.object({
    status: z.literal('script_error'),
    spaceId: z.number().int(),
    error: z.object({
      name: z.string(),
      message: z.string(),
      code: z.string().optional(),
    }).strict(),
  }).strict(),
])

/** Structured result written when closing an owned Task Space during Session teardown. */
export const closeSpaceResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('already_closed') }).strict(),
  z.object({ status: z.literal('skipped_user_in_control') }).strict(),
  z.object({
    status: z.literal('closed'),
    closedSpace: z.boolean(),
    preservedUnmanagedCount: z.number().int(),
  }).strict(),
])

/** Validated Task Space open receipt. */
export type OpenSpaceResult = z.infer<typeof openSpaceResultSchema>
/** Validated `ego_exec` wrapper receipt. */
export type ExecResult = z.infer<typeof execResultSchema>
/** Validated Task Space teardown receipt. */
export type CloseSpaceResult = z.infer<typeof closeSpaceResultSchema>
/** Validated managed Page summary. */
export type PageSummary = z.infer<typeof pageSummarySchema>

/**
 * Normalize Windows backslashes to forward slashes for Ego Lite JS path arguments.
 * @param filePath - host filesystem path passed into generated JavaScript.
 * @returns forward-slash path safe for Ego Lite file arguments.
 */
export function toEgoPath(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

/**
 * Build the `ego-browser nodejs` script that creates one isolated Task Space for a live Session.
 * @param options - unique Task Space name, optional profile id, and host metadata file path.
 * @returns UTF-8 JavaScript source for stdin execution.
 */
export function buildOpenSpaceScript(options: {
  spaceName: string
  profileId?: string
  resultPath: string
}): string {
  const createExpr = options.profileId === undefined
    ? `await taskSpace(${JSON.stringify(options.spaceName)})`
    : `await taskSpace(${JSON.stringify(options.spaceName)}, { profileId: ${JSON.stringify(options.profileId)} })`
  return [
    'const { writeFile } = await import("node:fs/promises");',
    `const __task = ${createExpr};`,
    'const __pages = [];',
    'for (const __p of await __task.pages()) {',
    '  __pages.push({ label: __p.label, url: await __p.url(), title: await __p.title() });',
    '}',
    `await writeFile(${JSON.stringify(toEgoPath(options.resultPath))}, JSON.stringify({`,
    '  spaceId: __task.spaceId,',
    '  name: __task.name,',
    '  ownership: __task.ownership ?? "agent",',
    '  pages: __pages,',
    '}), "utf8");',
  ].join('\n')
}

/**
 * Build the `ego-browser nodejs` script that binds the Session's Task Space, runs user JS
 * inside an isolated `AsyncFunction`, collects `attachScreenshot()` files, and writes structured metadata.
 * @param options - Task Space id, user script, control flags, private file paths, and screenshot cap.
 * @returns UTF-8 JavaScript source for stdin execution.
 */
export function buildExecScript(options: {
  spaceId: number
  script: string
  takeOver: boolean
  claim: boolean
  resultPath: string
  screenshotDir: string
  maxScreenshots: number
}): string {
  return [
    'const { writeFile } = await import("node:fs/promises");',
    `const __spaceId = ${JSON.stringify(options.spaceId)};`,
    `const __resultPath = ${JSON.stringify(toEgoPath(options.resultPath))};`,
    `const __screenshotDir = ${JSON.stringify(toEgoPath(options.screenshotDir))};`,
    `const __maxScreenshots = ${JSON.stringify(options.maxScreenshots)};`,
    `const __takeOver = ${JSON.stringify(options.takeOver)};`,
    `const __claim = ${JSON.stringify(options.claim)};`,
    `const __userScript = ${JSON.stringify(options.script)};`,
    'const __writeResult = async (payload) => {',
    '  await writeFile(__resultPath, JSON.stringify(payload), "utf8");',
    '};',
    'const __entry = (await listTaskSpaces()).find((s) => s.id === __spaceId);',
    'if (!__entry) {',
    '  await __writeResult({ status: "space_closed", spaceId: __spaceId });',
    '  return;',
    '}',
    'if (__entry.ownership === "agentDelegatedToUser" && !__takeOver) {',
    '  await __writeResult({ status: "user_in_control", spaceId: __spaceId, ownership: __entry.ownership });',
    '  return;',
    '}',
    'if (__entry.ownership === "user" && !__claim) {',
    '  await __writeResult({ status: "user_owned", spaceId: __spaceId, ownership: __entry.ownership });',
    '  return;',
    '}',
    'const __task = __entry.ownership === "agentDelegatedToUser"',
    '  ? await takeOverTaskSpace(__spaceId)',
    '  : __entry.ownership === "user"',
    '    ? await claimTaskSpace(__spaceId)',
    '    : await taskSpace(__spaceId);',
    'let __managedPages = await __task.pages();',
    'if (__managedPages.length === 0 && (__takeOver || __claim)) {',
    '  const __boundary = typeof __task.userPage === "function" ? __task.userPage() : undefined;',
    '  if (__boundary) {',
    '    __managedPages = [__boundary];',
    '  } else {',
    '    const __tabs = await __task.tabs();',
    '    if (__tabs.length > 0 && __tabs[0]?.page) {',
    '      __managedPages = [await __task.adopt(__tabs[0].page)];',
    '    }',
    '  }',
    '}',
    'const __primaryPage = __managedPages[0];',
    'const __screenshots = [];',
    'const __attachScreenshot = async (targetPage = __primaryPage, shotOptions = {}) => {',
    '  if (!targetPage || typeof targetPage.screenshot !== "function") {',
    '    throw new Error("attachScreenshot requires an active Page handle");',
    '  }',
    '  if (__screenshots.length >= __maxScreenshots) {',
    '    throw new Error(`attachScreenshot limit exceeded (max ${__maxScreenshots} per call)`);',
    '  }',
    '  const __file = `shot-${__screenshots.length + 1}.png`;',
    '  const __abs = `${__screenshotDir}/${__file}`;',
    '  await targetPage.screenshot({ ...shotOptions, path: __abs });',
    '  const __label = typeof targetPage.label === "string" ? targetPage.label : undefined;',
    '  const __url = typeof targetPage.url === "function" ? await targetPage.url().catch(() => undefined) : undefined;',
    '  __screenshots.push({ file: __file, ...__label === undefined ? {} : { label: __label }, ...__url === undefined ? {} : { url: __url } });',
    '  return __abs;',
    '};',
    'const __AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;',
    'let __returned;',
    'try {',
    '  const __run = new __AsyncFunction("task", "page", "attachScreenshot", "console", "cliLog", `"use strict";\\n${__userScript}`);',
    '  const __log = typeof cliLog === "function" ? cliLog : (...args) => console.log(...args);',
    '  __returned = await __run(__task, __primaryPage, __attachScreenshot, console, __log);',
    '} catch (__error) {',
    '  const __errObj = __error instanceof Error ? __error : undefined;',
    '  const __code = typeof __error === "object" && __error !== null && typeof __error.error_code === "string" ? __error.error_code : undefined;',
    '  await __writeResult({',
    '    status: "script_error",',
    '    spaceId: __spaceId,',
    '    error: {',
    '      name: __errObj ? __errObj.name : "Error",',
    '      message: __errObj ? __errObj.message : String(__error),',
    '      ...__code === undefined ? {} : { code: __code },',
    '    },',
    '  });',
    '  throw __error;',
    '}',
    'let __returnValue;',
    'if (__returned !== undefined) {',
    '  if (typeof __returned === "string") {',
    '    __returnValue = __returned;',
    '  } else {',
    '    try { __returnValue = JSON.stringify(__returned, null, 2); } catch { __returnValue = String(__returned); }',
    '  }',
    '}',
    'const __after = (await listTaskSpaces()).find((s) => s.id === __spaceId);',
    'const __finalPages = [];',
    'if (__after && __after.ownership === "agent") {',
    '  try {',
    '    for (const __p of await __task.pages()) {',
    '      __finalPages.push({ label: __p.label, url: await __p.url(), title: await __p.title() });',
    '    }',
    '  } catch {',
    '    // Page inspection can race with script-initiated finish() or tab closure.',
    '  }',
    '}',
    'await __writeResult({',
    '  status: "ok",',
    '  spaceId: __spaceId,',
    '  ...__after?.ownership === undefined ? {} : { ownership: __after.ownership },',
    '  closed: __after === undefined,',
    '  pages: __finalPages,',
    '  screenshots: __screenshots,',
    '  ...__returnValue === undefined ? {} : { returnValue: __returnValue },',
    '});',
  ].join('\n')
}

/**
 * Build the `ego-browser nodejs` script that closes a Session-owned Task Space during teardown.
 * Respects user control by leaving spaces delegated to the user open instead of seizing control.
 * @param options - owned Task Space id and host metadata file path.
 * @returns UTF-8 JavaScript source for stdin execution.
 */
export function buildCloseSpaceScript(options: {
  spaceId: number
  resultPath: string
}): string {
  return [
    'const { writeFile } = await import("node:fs/promises");',
    `const __spaceId = ${JSON.stringify(options.spaceId)};`,
    `const __resultPath = ${JSON.stringify(toEgoPath(options.resultPath))};`,
    'const __writeResult = async (payload) => {',
    '  await writeFile(__resultPath, JSON.stringify(payload), "utf8");',
    '};',
    'const __entry = (await listTaskSpaces()).find((s) => s.id === __spaceId);',
    'if (!__entry) {',
    '  await __writeResult({ status: "already_closed" });',
    '  return;',
    '}',
    'if (__entry.ownership === "agentDelegatedToUser") {',
    '  await __writeResult({ status: "skipped_user_in_control" });',
    '  return;',
    '}',
    'const __task = __entry.ownership === "user"',
    '  ? await claimTaskSpace(__spaceId)',
    '  : await taskSpace(__spaceId);',
    'const __receipt = await __task.finish({ keep: [] });',
    'await __writeResult({',
    '  status: "closed",',
    '  closedSpace: Boolean(__receipt?.closedSpace),',
    '  preservedUnmanagedCount: Number(__receipt?.preservedUnmanagedCount ?? 0),',
    '});',
  ].join('\n')
}

/**
 * Build the `ego-browser nodejs` script that prints topic-scoped API help without touching any Task Space.
 * @param topic - API topic passed to Ego Lite's built-in `help()` helper.
 * @returns UTF-8 JavaScript source for stdin execution.
 */
export function buildTopicHelpScript(topic: string): string {
  return `help(${JSON.stringify(topic)});\n`
}
