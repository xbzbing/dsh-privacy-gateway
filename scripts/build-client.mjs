#!/usr/bin/env node
/**
 * Builds the client half: `src/client/index.ts` bundled into one file,
 * `lib/client.js`, wrapped in the `window.__ModuleLoader__.load({ id,
 * factory })` closure the Web shell loads. react and react-dom stay external:
 * the loader's `require` provides them. Harness Client packages are
 * deliberately not external and not imported: the plugin contract forbids
 * loading them as modules, so an accidental import fails the build.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { name } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const external = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']
const outfile = resolve(root, 'lib/client.js')

/**
 * Refuse Harness packages as client module imports, direct or transitive.
 * Dropping the external wildcard only fails an unresolvable package; a copy
 * present in node_modules would otherwise be bundled silently.
 */
/** @type {import('esbuild').Plugin} */
const noHarnessModules = {
  name: 'no-harness-client-modules',
  setup(build) {
    build.onResolve({ filter: /^@deepseek-ai\// }, (args) => ({
      errors: [{ text: `The client bundle must not load Harness packages as modules: ${args.path} (imported by ${args.importer})` }],
    }))
  },
}

await esbuild.build({
  entryPoints: [resolve(root, 'src/client/index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external,
  plugins: [noHarnessModules],
  minify: true,
  sourcemap: false,
  logOverride: { 'commonjs-variable-in-esm': 'silent' },
  outfile,
  logLevel: 'info',
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;`,
  },
  footer: { js: 'return module.exports;\n} });' },
})

// Keep the module boundary a fact of the artifact, not only of the source:
// the loader provides react and react-dom, and no Harness module is allowed.
const bundle = readFileSync(outfile, 'utf8')
const required = [...new Set([...bundle.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1] ?? ''))]
const unexpected = required.filter((specifier) => !external.includes(specifier))
if (unexpected.length > 0) throw new Error(`lib/client.js requires modules outside the allowed externals: ${unexpected.join(', ')}`)
if (bundle.includes('@deepseek-ai/')) throw new Error('lib/client.js must not reference Harness packages')
