import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The manifest, for the packaging assertions below. */
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  engines?: { node?: string; dsh?: string }
}

/**
 * Both packages the plugin reads at load time are optional peers the host
 * provides: schemastery for the settings schema, typert-protocol for the
 * settings card's Remote service. A static import of either cannot be caught, so
 * one unresolvable optional package used to fail the whole entry — gateway,
 * `/privacy` and the records went with the card, and the host keeps a failed
 * import for the life of the process. This imports the two modules from a tree
 * with no `node_modules` above it, which is what such a host looks like from
 * their side.
 */
test('the plugin loads where its optional peers do not resolve', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pgw-no-peers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true })
  const at = (file: string) => pathToFileURL(join(dir, 'src', file)).href
  const script = [
    `const remote = await import(${JSON.stringify(at('remote.ts'))})`,
    `const config = await import(${JSON.stringify(at('config.ts'))})`,
    'const first = remote.hasRemoteProtocol()',
    'const second = remote.hasRemoteProtocol()',
    'console.log(JSON.stringify({',
    '  protocol: first,',
    '  retried: second,',
    '  serviceClass: remote.PrivacyGatewayService === undefined,',
    '  factory: typeof remote.createPrivacyGatewayService === "function",',
    '  schema: config.Config === undefined,',
    '  enabled: config.resolveConfig({}).enabled,',
    '}))',
  ].join('\n')
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
  const seen = JSON.parse(out.trim()) as { protocol: boolean; retried: boolean; serviceClass: boolean; factory: boolean; schema: boolean; enabled: boolean }
  assert.equal(seen.protocol, false, `the copy must see no protocol; something above ${dir} provides it`)
  assert.equal(seen.retried, false, 'a failed load is not remembered as a failure, so the entry can ask again')
  assert.equal(seen.serviceClass, true, 'with no protocol there is no class to mount, and the module still loads')
  assert.equal(seen.factory, true, 'the factory is what the entry mounts once a retried load succeeds')
  assert.equal(seen.schema, true, 'without schemastery there is no settings form, and nothing else asks for one')
  assert.equal(seen.enabled, true, 'the gateway runs on the defaults the cordis config does not override')
})

/**
 * Both packages must stay peers. As a dependency, pnpm installs the version its
 * range resolves to beside the host's own — `^3.18.4` resolves to a stable
 * 3.19.0 while the host runs 3.20.0-alpha.2, and a pre-release is not admitted
 * by a range whose comparator names another version, `>=3.18.4-0 <4` included —
 * and every profile install that changes the dependency set rewrites that
 * private copy. A host that imports the plugin inside that window caches the
 * failure until it restarts. A peer leaves one copy, the host's (AGENTS.md,
 * 「宿主共享的包用可选 peer」).
 */
test('the host-shared packages are optional peers, so pnpm nests no private copy', () => {
  for (const name of ['@deepseek-ai/schemastery', '@deepseek-ai/dsh-typert-protocol']) {
    assert.equal(pkg.dependencies?.[name], undefined, `${name} as a dependency makes pnpm install a second copy`)
    assert.ok(pkg.peerDependencies?.[name], `${name} is what the host provides`)
    assert.equal(pkg.peerDependenciesMeta?.[name]?.optional, true, `${name} must stay optional: a missing one degrades, it does not fail the entry`)
  }
})

/**
 * The host gates compatibility on `engines.dsh` alone (`dsh-app-boot`'s
 * `evaluatePluginCompatibility`), and only falls back to `@deepseek-ai/dsh*`
 * peers when the field is absent — this plugin has no such peer, so without the
 * field nothing stops it loading onto a host it was never tested on. The host
 * evaluates the range with `includePrerelease`, which makes `<0.3.0` admit
 * `0.3.0-alpha.1`: the `-0` in `<0.3.0-0` is what keeps the next line out.
 */
test('the manifest gates the hosts this plugin supports', () => {
  assert.equal(pkg.engines?.node, '>=24.9.0', 'the Node floor is the one DSH 0.2.2 declares for itself')
  const dsh = pkg.engines?.dsh
  assert.ok(dsh !== undefined, 'engines.dsh is the only gate the host reads')
  assert.match(dsh, /^>=0\.2\.2-rc\.1 /, 'the floor is the release line the devDependencies pair with')
  assert.match(dsh, / <0\.3\.0-0$/, '`<0.3.0` would admit 0.3.0-alpha.1 under includePrerelease')
})

/**
 * The @deepseek-ai packages ship with DSH itself, one set per DSH release. An
 * alpha build is the development line and is replaced by the next publish, so a
 * devDependency pinned to one ties the tests to a combination that will not
 * exist; the release-candidate line is the combination a host actually runs.
 */
test('the @deepseek-ai devDependencies sit on the release-candidate line', () => {
  for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
    if (!name.startsWith('@deepseek-ai/')) continue
    assert.doesNotMatch(String(version), /-alpha/, `${name} must pair with a published rc line, not an alpha development build`)
  }
})
