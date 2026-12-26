import assert from 'node:assert/strict'
import test from 'node:test'
import { makeToolListeners, type ToolListener } from '../src/tool-restore.ts'

const secret = 'synthetic original text'

/** Only the code may select a trusted identity. Every other host field may contain the restored argument. */
async function failedCall(code: string | undefined, phase: 'prepare' | 'dispatch') {
  const exec = {
    name: 'apply_patch', callId: 'patch', agent: { id: 's' }, signal: new AbortController().signal,
    definition: { host: 'bound' }, toolStep: { declares: () => true }, arguments: { input: 'masked' },
  }
  const result = {
    isError: true, content: [secret], additionalContexts: [secret], meta: secret,
    error: { message: secret, info: code ? { name: secret, code, reason: secret } : undefined },
  }
  let dispatched = 0
  const execute: ToolListener = makeToolListeners({
    prepare: () => ({ args: { input: secret }, project: text => text, authorize: () => true }),
    authorization: () => exec.toolStep,
    pipeline: () => ({
      async prepare(input) {
        if (phase === 'prepare') return { kind: 'post-result', result }
        return { kind: 'dispatch', exec: { ...input, definition: exec.definition } }
      },
      async dispatch(target) {
        dispatched++
        return { result: await execute(target, async () => result) }
      },
    }),
  }).execute
  let fallbacks = 0
  const failed = await execute(exec, async () => { fallbacks++; return result })
  assert.equal(fallbacks, 0)
  assert.equal(dispatched, phase === 'dispatch' ? 1 : 0)
  assert.ok(failed.isError && failed.error)
  assert.ok(!JSON.stringify(failed).includes(secret))
  assert.deepEqual(failed.content, [{ type: 'text', text: `Error: ${failed.error.message}` }])
  assert.doesNotMatch(failed.error.message, /retry|try again/i)
  return failed.error
}

test('patch refusals preserve the syntax and symbolic link codes and explain why nothing changed', async () => {
  for (const [code, reason] of [['PATCH_SYNTAX', /syntax/i], ['PATCH_SYMLINK_SOURCE', /symbolic link/i]] as const) {
    const error = await failedCall(code, 'dispatch')
    assert.deepEqual(error.info, { name: 'PatchToolError', code })
    assert.match(error.message, reason)
    assert.match(error.message, /no files (?:were )?changed/i)
  }
})

test('auto review denial and reviewer failure stay distinct without exposing the reviewer reason', async () => {
  const denied = await failedCall('AUTO_REVIEW_DENIED', 'prepare')
  const failed = await failedCall('AUTO_REVIEW_FAILED', 'prepare')
  assert.deepEqual(denied.info, { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED' })
  assert.deepEqual(failed.info, { name: 'AutoReviewFailedError', code: 'AUTO_REVIEW_FAILED' })
  assert.match(denied.message, /denied/i)
  assert.match(failed.message, /failed/i)
})

test('file tool validation, host resolution and tool registry failures preserve their official identities', async () => {
  for (const [code, name] of [
    ['INVALID_ARGS', 'ToolArgsError'], ['INVALID_TOOL_OUTPUT', 'ToolOutputError'], ['UNSUPPORTED_SCHEMA', 'JsonSchemaError'],
    ['UNKNOWN_TOOL', 'ToolNotFoundError'], ['INVALID_TOOL_COMPOSITION', 'ToolCompositionError'],
    ['TOOL_CONTEXT_UNAVAILABLE', 'ToolContextUnavailableError'], ['TOOL_REGISTRY_UNAVAILABLE', 'ToolRegistryUnavailableError'],
    ['HOST_UNAVAILABLE', 'HostUnavailableError'], ['HOST_UNSUPPORTED', 'HostUnsupportedError'],
  ] as const) {
    const error = await failedCall(code, code.startsWith('INVALID_') ? 'dispatch' : 'prepare')
    assert.deepEqual(error.info, { name, code })
    if (code === 'INVALID_TOOL_OUTPUT') assert.match(error.message, /check.*files/i)
  }
})

test('missing and lookalike error codes cannot expose data or imply the operation is safe to repeat', async () => {
  for (const code of [undefined, `PATCH_${secret}`, `AUTO_REVIEW_DENIED_${secret}`, '__proto__']) {
    const error = await failedCall(code, 'prepare')
    assert.equal(error.info, undefined)
    assert.ok(error.message.length > 0)
  }
})
