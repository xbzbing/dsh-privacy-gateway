import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { projectFileResult } from './redact/file-result.ts'

/** The public tools/execute waterfall and @deepseek-ai/dsh-tools/pipeline stages. */
interface Execution {
  readonly name: string
  readonly callId: string
  readonly agent?: { id: string }
  readonly arguments: unknown
  readonly toolStep?: { declares(definition: object): boolean }
  readonly definition?: { host?: string; origin?: { name: string } }
  readonly host?: unknown
  readonly parent?: unknown
  readonly signal: AbortSignal
}

interface Result {
  isError: boolean
  value?: unknown
  content: unknown[]
  error?: { message: string; info?: { name: string; code: string } }
}

interface Pipeline {
  prepare(input: Execution): Promise<{ kind: 'dispatch'; exec: Execution } | { kind: 'post-result' | 'final-result'; result: Result }>
  dispatch(exec: Execution): Promise<{ result: Result }>
}

interface ToolsContext {
  tools: { get(name: string, agent: Execution['agent']): Execution['definition'] }
}

type PipelineConstructor = new (ctx: ToolsContext, source: {
  get(name: string, agent: Execution['agent'], step: Execution['toolStep']): Execution['definition']
}) => Pipeline

/** Use the launcher's anchor or DSH's profile resolver, never the shell environment.
 * Node owns module caching. A remount can select a different host installation. */
export function filePipeline(ctx: ToolsContext, installAnchor?: string): Pipeline | undefined {
  const load = createRequire(installAnchor && isAbsolute(installAnchor) ? installAnchor : import.meta.url)
  let PipelineClass: PipelineConstructor
  try {
    PipelineClass = load('@deepseek-ai/dsh-tools/pipeline').ToolExecutionPipeline
    if (typeof PipelineClass?.prototype?.prepare !== 'function' || typeof PipelineClass.prototype.dispatch !== 'function') return
  } catch {
    return
  }
  return new PipelineClass(ctx, {
    get(name, agent, step) {
      const definition = ctx.tools.get(name, agent)
      return definition && step?.declares(definition) ? definition : undefined
    },
  })
}

export interface PreparedWrite {
  args: Record<string, unknown>
  project(text: string): string
  /** Every mapping this prepared content used must still be authorized at write time. */
  authorize(): boolean
}

interface Options {
  pipeline(): Pipeline | undefined
  authorization(session: string): object | undefined
  prepare(session: string, name: string, args: unknown): PreparedWrite | undefined
}

function failure(message: string, info?: { name: string; code: string }): Result {
  return { isError: true, error: { message, ...(info && { info }) }, content: [{ type: 'text', text: `Error: ${message}` }] }
}

// Keep the host's routable identities, but rebuild all text from constants.
// Free-form messages, error names and review reasons may echo restored arguments.
const errors = new Map<string, [string, string]>([
  ['ABORTED', ['AbortError', 'File operation cancelled. Check the affected files for changes.']],
  ['ABORTED_BEFORE_DISPATCH', ['AbortError', 'File operation cancelled before dispatch.']],
  ['AUTO_REVIEW_DENIED', ['AutoReviewDeniedError', 'Auto review denied the file operation. It did not run.']],
  ['AUTO_REVIEW_FAILED', ['AutoReviewFailedError', 'Auto review failed. The file operation did not run.']],
  ['APPROVAL_REJECTED', ['ApprovalError', 'File operation rejected by the user.']],
  ['APPROVAL_CANCELLED', ['ApprovalError', 'File operation approval cancelled.']],
  ['APPROVAL_UNAVAILABLE', ['ApprovalError', 'File operation approval unavailable.']],
  ['SANDBOX_ESCALATION_INVALID_ARGUMENT', ['SandboxEscalationError', 'Invalid sandbox permission request.']],
  ['SANDBOX_ESCALATION_UNAVAILABLE', ['SandboxEscalationError', 'Sandbox permission approval unavailable.']],
  ['SANDBOX_ESCALATION_REJECTED', ['SandboxEscalationError', 'Sandbox permission request rejected.']],
  ['SANDBOX_ESCALATION_CANCELLED', ['SandboxEscalationError', 'Sandbox permission request cancelled.']],
  ['HOST_UNAVAILABLE', ['HostUnavailableError', 'The selected execution host is unavailable.']],
  ['HOST_UNSUPPORTED', ['HostUnsupportedError', 'The file tool does not support the selected execution host.']],
  ['TOOL_CONTEXT_UNAVAILABLE', ['ToolContextUnavailableError', 'The required file tool context is unavailable.']],
  ['TOOL_REGISTRY_UNAVAILABLE', ['ToolRegistryUnavailableError', 'The tool registry is unavailable.']],
  ['UNKNOWN_TOOL', ['ToolNotFoundError', 'The requested file tool is unavailable in this step.']],
  ['INVALID_TOOL_COMPOSITION', ['ToolCompositionError', 'The file tool is misconfigured.']],
  ['UNSUPPORTED_SCHEMA', ['JsonSchemaError', 'The tool schema is unsupported.']],
  ['INVALID_ARGS', ['ToolArgsError', 'Invalid file tool arguments. Check the input against the tool schema.']],
  ['INVALID_TOOL_OUTPUT', ['ToolOutputError', 'Invalid file tool output. Check the affected files for changes.']],
  ['PATCH_SYNTAX', ['PatchToolError', 'Invalid patch syntax. No files were changed.']],
  ['PATCH_SYMLINK_SOURCE', ['PatchToolError', 'A patch cannot move or delete a symbolic link. No files were changed.']],
  ['FS_NOT_FOUND', ['FsError', 'File not found.']],
  ['FS_NOT_DIRECTORY', ['FsError', 'Expected a directory.']],
  ['FS_NOT_TEXT', ['FsError', 'Expected a text file.']],
  ['FS_NOT_REGULAR_FILE', ['FsError', 'Expected a regular file.']],
  ['FS_TOO_LARGE', ['FsError', 'File too large.']],
  ['FS_PERMISSION_DENIED', ['FsError', 'File access denied.']],
  ['FS_SANDBOX_DENIED', ['FsError', 'File access denied by the sandbox.']],
  ['FS_IO_ERROR', ['FsError', 'File I/O failed. Check the affected files for changes.']],
  ['FS_EDIT_NOT_FOUND', ['FsError', 'No match for old_string. Re-read the file.']],
  ['FS_AMBIGUOUS_EDIT', ['FsError', 'Multiple matches for old_string. Provide more context.']],
  ['FS_NOT_OBSERVED', ['FsError', 'Read the file before editing it.']],
  ['FS_STALE_VERSION', ['FsError', 'The file changed. Re-read it before editing.']],
  ['FS_ABORTED', ['FsError', 'File operation aborted. Check the affected files for changes.']],
  ['FS_PATCH_MISMATCH', ['FsError', 'Patch does not match the file. Re-read it before editing.']],
  ['FS_SAME_TARGET', ['FsError', 'Source and destination refer to the same file.']],
  ['FS_ALREADY_EXISTS', ['FsError', 'File already exists.']],
  ['TOOL_TIMEOUT', ['ToolTimeoutError', 'File operation timed out. Check the affected files for changes.']],
])

function safeFailure(code?: string): Result {
  const known = code && errors.get(code)
  if (known) return failure(known[1], { name: known[0], code })
  return failure('Restored file operation denied or failed. Check the affected files for changes.')
}

export type ToolListener = (exec: Execution, next: () => Promise<Result>) => Promise<Result>

type Decision = { kind: 'accept' | 'block'; additionalContexts?: unknown[]; feedback?: unknown[]; info?: { name: string; code: string } }
export type PostListener = (exec: Execution, result: Result, next: () => Promise<Decision>) => Promise<Decision>

export function makeToolListeners(options: Options): { execute: ToolListener; post: PostListener } {
  // DSH only knows whether the outer body ran. For a successful inner write,
  // cancellation during post-execute must not be reported as safe to retry.
  const completed = new WeakSet<Execution>()
  const post: PostListener = async (exec, result, next) => {
    if (!completed.delete(exec) || result.isError) return next()
    const decision = await next()
    if (decision.kind === 'block' || !exec.signal.aborted) return decision
    const aborted = safeFailure('ABORTED')
    return { kind: 'block', feedback: aborted.content, info: aborted.error?.info, additionalContexts: decision.additionalContexts }
  }
  interface Pending { expected?: Execution; entered: boolean; authorization: object; write: PreparedWrite }
  const pending = new AsyncLocalStorage<Pending>()
  const execute: ToolListener = async (exec, next) => {
    const { agent, callId, signal, toolStep } = exec
    const name = exec.definition?.origin?.name ?? exec.name
    if (name !== 'write' && name !== 'edit' && name !== 'apply_patch') return next()
    const inner = pending.getStore()
    if (inner) {
      if (inner.entered || inner.expected !== exec || !agent || inner.authorization !== options.authorization(agent.id) || !inner.write.authorize()) {
        return failure('Privacy gateway refused a changed file tool or execution policy.')
      }
      inner.entered = true
      return next()
    }
    let write: PreparedWrite | undefined
    try {
      write = options.prepare(agent?.id ?? '', name, exec.arguments)
    } catch {
      return failure('Privacy gateway refused an unsafe or unresolved file placeholder. Re-read the file and make a targeted edit.')
    }
    if (!write) return next()
    if (signal.aborted) return safeFailure('ABORTED_BEFORE_DISPATCH')
    if (!agent?.id || !toolStep || name !== exec.name || exec.definition?.host !== 'bound' || exec.host !== undefined || exec.parent !== undefined) {
      return failure('Privacy gateway restores file content only for direct local file calls with a declared tool step.')
    }
    // Only the outer batch completes the result, so post-execute, presentation,
    // repeat detection and session events all see one masked invocation.
    // An approval can outlive its step. A newer step's permission cannot
    // authorize arguments prepared under the old one.
    const authorization = options.authorization(agent.id)
    if (!authorization) return failure('Privacy gateway could not confirm the file operation step.')
    const state: Pending = { entered: false, authorization, write }
    return pending.run(state, async () => {
      try {
        const pipeline = options.pipeline()
        if (!pipeline) return failure('The host file restoration pipeline is unavailable.')
        const stage = await pipeline.prepare({ name, callId, agent, toolStep, signal, arguments: write.args })
        if (stage.kind !== 'dispatch') return safeFailure(stage.result.error?.info?.code)
        const target = stage.exec
        if (target.definition !== exec.definition || target.name !== name || target.agent !== agent || target.toolStep !== toolStep ||
            target.callId !== callId || target.host !== undefined || target.parent !== undefined) {
          return failure('Privacy gateway refused a changed file tool or execution target.')
        }
        state.expected = target
        if (!write.authorize()) return safeFailure()
        const { result } = await pipeline.dispatch(target)
        if (result.isError) return safeFailure(result.error?.info?.code)
        if (!state.entered) return safeFailure()
        if (signal.aborted) return safeFailure('ABORTED')
        completed.add(exec)
        return { isError: false, value: projectFileResult(name, result.value, write.project), content: [] }
      } catch {
        return failure('Could not confirm the restored file operation. Check the affected files for changes.')
      }
    })
  }
  return { execute, post }
}
