#!/usr/bin/env node
// The plugin's build pipeline. Never run cmake by hand: this script is the one way in.
//
//   node plugin/scripts/build-plugin.mjs   configure + compile VST3, AU and Standalone, copy the
//                                          webapp (ui/dist if it is already built, else
//                                          plugin/placeholder) into each bundle, and sign ad-hoc
//
// It never installs anything: the bundles stay in plugin/build/Stemista_artefacts.
// Flags: --universal (arm64 + x86_64, built in plugin/build-universal), --ui (build ui/ first:
// `npm --prefix ui ci && npm --prefix ui run build`), --debug.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { NAME } from './product.mjs'
import { PLUGIN, buildDir, bundles } from './artefacts.mjs'
import { buildId } from './build-id.mjs'

const args = process.argv.slice(2)
const UNIVERSAL = args.includes('--universal')
const CONFIG = args.includes('--debug') ? 'Debug' : 'Release'
const ROOT = join(PLUGIN, '..')
const BUILD = buildDir(UNIVERSAL)
const UI = join(ROOT, 'ui')
const BUNDLES = bundles(UNIVERSAL, CONFIG)

const run = (cmd, argv, opts = {}) => {
  console.log(`  > ${cmd} ${argv.join(' ')}`)
  execFileSync(cmd, argv, { stdio: 'inherit', ...opts })
}
const step = (title) => console.log(`\n=== ${title} ===\n`)

step('JUCE')
if (!existsSync(join(PLUGIN, 'JUCE/CMakeLists.txt'))) run('node', [join(PLUGIN, 'scripts/setup-juce.mjs')])
else console.log('  plugin/JUCE present')

let webapp = join(PLUGIN, 'placeholder')
if (args.includes('--ui') && existsSync(join(UI, 'package.json'))) {
  step('Web UI')
  run('npm', ['--prefix', UI, 'ci'])
  run('npm', ['--prefix', UI, 'run', 'build'])
}
if (existsSync(join(UI, 'dist/index.html'))) webapp = join(UI, 'dist')
console.log(`  webapp: ${webapp === join(PLUGIN, 'placeholder') ? 'placeholder (ui/dist not built)' : 'ui/dist'}`)

step(`Compile (${CONFIG})`)
const id = buildId()
console.log(`  build ${id.label}`)
mkdirSync(BUILD, { recursive: true })
run('cmake', ['-S', PLUGIN, '-B', BUILD, `-DCMAKE_BUILD_TYPE=${CONFIG}`, `-DSTEMISTA_UNIVERSAL=${UNIVERSAL ? 'ON' : 'OFF'}`,
  `-DSTEMISTA_BUILD_NUMBER=${id.number}`, `-DSTEMISTA_COMMIT=${id.commit}`])
run('cmake', ['--build', BUILD, '--config', CONFIG, '--target', 'Stemista_All', '-j', String(cpus().length)])

step('Webapp into the bundles, then sign')
for (const [name, bundle] of Object.entries(BUNDLES)) {
  if (!existsSync(bundle)) {
    console.error(`  missing ${name}: ${bundle}`)
    process.exit(1)
  }
  const dest = join(bundle, 'Contents/Resources/webapp')
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  cpSync(webapp, dest, { recursive: true })
  // ui/dist gets its title from its own build; the placeholder page is filled in here.
  const page = join(dest, 'index.html')
  writeFileSync(page, readFileSync(page, 'utf8').replaceAll('%PRODUCT_NAME%', NAME))
  // Resources first, signature last: codesign seals the webapp too.
  execFileSync('xattr', ['-cr', bundle])
  run('codesign', ['--force', '--deep', '--sign', '-', bundle])
}

console.log(`\nBuilt and signed, not installed:\n${Object.values(BUNDLES).map((b) => `  ${b}`).join('\n')}\n`)
