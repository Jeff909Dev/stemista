#!/usr/bin/env node
// The plugin's build pipeline, on macOS and Windows. Never run cmake by hand: this script is the one
// way in.
//
//   node plugin/scripts/build-plugin.mjs   configure + compile VST3, AU and Standalone (Windows: VST3
//                                          and Standalone), copy the webapp (ui/dist if it is already
//                                          built, else plugin/placeholder) into each bundle, and on
//                                          macOS sign ad-hoc
//
// It never installs anything: the bundles stay in plugin/build/Stemista_artefacts. On Windows the
// Standalone is Standalone/Stemista.exe with webapp/ and WebView2Loader.dll beside it, and the VST3
// carries WebView2Loader.dll next to its DLL in Contents/x86_64-win.
// Flags: --universal (macOS arm64 + x86_64, built in plugin/build-universal), --ui (build ui/ first:
// `npm --prefix ui ci && npm --prefix ui run build`), --debug, --webview2 <dir> (Windows: the folder
// that holds the Microsoft.Web.WebView2 NuGet package; else STEMISTA_WEBVIEW2_DIR, else the user's
// NuGet folder).
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { NAME } from './product.mjs'
import { MAC, PLUGIN, WIN, buildDir, bundles, configureArgs, webappFolder } from './artefacts.mjs'
import { buildId } from './build-id.mjs'

const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const UNIVERSAL = args.includes('--universal')
const CONFIG = args.includes('--debug') ? 'Debug' : 'Release'
const ROOT = join(PLUGIN, '..')
const BUILD = buildDir(UNIVERSAL)
const UI = join(ROOT, 'ui')
const BUNDLES = bundles(UNIVERSAL, CONFIG)

const run = (cmd, argv, opts = {}) => {
  console.log(`  > ${cmd} ${argv.join(' ')}`)
  // npm is npm.cmd on Windows, which only a shell starts.
  execFileSync(cmd, argv, { stdio: 'inherit', shell: WIN && cmd === 'npm', ...opts })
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
run('cmake', configureArgs({ universal: UNIVERSAL, config: CONFIG, id, webview2: option('--webview2') }))
run('cmake', ['--build', BUILD, '--config', CONFIG, '--target', 'Stemista_All', '-j', String(cpus().length)])

step(MAC ? 'Webapp into the bundles, then sign' : 'Webapp into the bundles')
for (const [name, bundle] of Object.entries(BUNDLES)) {
  if (!existsSync(bundle)) {
    console.error(`  missing ${name}: ${bundle}`)
    process.exit(1)
  }
  const dest = webappFolder(name, bundle)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  cpSync(webapp, dest, { recursive: true })
  // ui/dist gets its title from its own build; the placeholder page is filled in here.
  const page = join(dest, 'index.html')
  writeFileSync(page, readFileSync(page, 'utf8').replaceAll('%PRODUCT_NAME%', NAME))
  if (WIN) {
    // The editor loads WebView2 through the loader beside its binary (CMakeLists.txt copies it).
    const loader = join(name === 'app' ? join(bundle, '..') : join(bundle, 'Contents/x86_64-win'), 'WebView2Loader.dll')
    if (!existsSync(loader)) {
      console.error(`  missing ${loader}`)
      process.exit(1)
    }
  }
  if (!MAC) continue
  // Resources first, signature last: codesign seals the webapp too.
  execFileSync('xattr', ['-cr', bundle])
  run('codesign', ['--force', '--deep', '--sign', '-', bundle])
}

console.log(`\nBuilt${MAC ? ' and signed' : ''}, not installed:\n${Object.values(BUNDLES).map((b) => `  ${b}`).join('\n')}\n`)
