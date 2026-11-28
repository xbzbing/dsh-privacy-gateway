import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { apply } from '../src/index.ts'

/**
 * The settings card's Remote service is mounted by `ctx.plugin` on a child
 * fiber, so a failure there never reaches the plugin's own try/catch: the
 * gateway keeps working while every `/api/privacyGateway/*` call answers 404.
 * That happened with `@deepseek-ai/dsh-typert-protocol` 0.2.2-alpha.2, which
 * reads `ctx.root` as a property and throws on cordis 4.2
 * (`cannot get property "root" without inject`), so this mounts against a real
 * Cordis context and asks the service for an overview.
 */
test('the settings card service mounts under a real cordis context', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-mount-'))
  const previous = process.env.DSH_PRIVACY_GATEWAY_HOME
  process.env.DSH_PRIVACY_GATEWAY_HOME = join(dir, 'state')
  try {
    const app = new Context()
    // what the loader gives a plugin entry: the profile it runs from
    app.provide('profileContext', { dir: join(dir, 'profile') })
    app.plugin((ctx) => {
      apply(ctx as never, { record: false, restoreLog: false })
    })
    // a child fiber applies on its own turn
    await new Promise((resolve) => setTimeout(resolve, 20))
    const service = app.get('privacyGateway') as { overview(request: { limit: number }): Promise<{ intercept?: string; active: boolean }> } | undefined
    assert.ok(service, 'the Remote service is mounted; a dependency mismatch here makes every /api/privacyGateway call answer 404')
    const overview = await service.overview({ limit: 1 })
    assert.equal(overview.intercept, 'dispatcher', 'the overview says which half runs (docs/adr/0040)')
    assert.equal(typeof overview.active, 'boolean')
  } finally {
    if (previous === undefined) delete process.env.DSH_PRIVACY_GATEWAY_HOME
    else process.env.DSH_PRIVACY_GATEWAY_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
