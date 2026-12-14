#!/usr/bin/env node
// npm run installer: one macOS installer for Stemista, dist/Stemista-<version>-macOS.pkg.
//
// Runs the bridge and installer-script tests, builds the UI and a universal plugin (arm64 + x86_64,
// macOS 11+), stages the engine (its source, a universal stemista-render and the pinned uv, uv.mjs),
// packages the VST3, the AU, the Standalone, the Ableton bridge and the engine as installer choices
// (components.mjs), then expands the .pkg and checks it (verify-pkg.mjs). docs/installer.md says
// what goes where. It never installs anything on this Mac.
//
// Without STEMISTA_SIGN_APP, STEMISTA_SIGN_INSTALLER and STEMISTA_NOTARY_PROFILE the bundles and the
// engine's binaries stay signed ad-hoc and the .pkg is unsigned. With the three it signs every
// bundle inside out and each engine binary with Developer ID, the hardened runtime and a secure
// timestamp, signs the .pkg, notarizes and staples it, then checks the result with
// verify-pkg.mjs --signed.
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NAME } from '../scripts/product.mjs'
import { buildDir } from '../scripts/artefacts.mjs'
import { buildId } from '../scripts/build-id.mjs'
import { COMPONENTS, pkgFile, pkgId } from './components.mjs'
import { stageEngine } from './engine.mjs'
import { files, isMachO } from './macho.mjs'
import { UV_VERSION, universalUv } from './uv.mjs'

const fail = (message) => {
  console.error(`\ninstaller: ${message}\n`)
  process.exit(1)
}
const run = (cmd, argv) => {
  console.log(`  > ${cmd} ${argv.join(' ')}`)
  execFileSync(cmd, argv, { stdio: 'inherit' })
}
const step = (title) => console.log(`\n=== ${title} ===\n`)

const sign = (code, identity) => run('codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, code])

// Inside out: every other Mach-O in the bundle, deepest first, then the bundle, which signs its main
// executable. No entitlements: the plugin has no audio input bus, so the Standalone never opens the
// microphone, and WKWebView runs its JavaScript in WebKit's own processes.
const signBundle = (bundle, identity) => {
  const plist = join(bundle, 'Contents/Info.plist')
  const main = join(bundle, 'Contents/MacOS', execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim())
  const nested = files(bundle).filter((f) => f !== main && isMachO(f)).sort((a, b) => b.split('/').length - a.split('/').length)
  for (const code of [...nested, bundle]) sign(code, identity)
}

// The Developer ID identities, by name or SHA-1 as codesign and productbuild take them, and the
// notarytool keychain profile. docs/installer.md has the one-time setup.
const SIGNING = ['STEMISTA_SIGN_APP', 'STEMISTA_SIGN_INSTALLER', 'STEMISTA_NOTARY_PROFILE']
const unset = SIGNING.filter((v) => !process.env[v])
if (unset.length && unset.length < SIGNING.length) fail(`${unset.join(' and ')} not set: set all of ${SIGNING.join(', ')} or none`)
const [app, installer, notary] = SIGNING.map((v) => process.env[v])
const signing = unset.length ? null : { app, installer, notary }

const INSTALLER = new URL('.', import.meta.url).pathname
const ROOT = join(INSTALLER, '../..')
const STAGE = join(buildDir(true), 'installer')
const DOWNLOADS = join(buildDir(true), 'downloads')

const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const cmakeVersion = readFileSync(join(ROOT, 'plugin/CMakeLists.txt'), 'utf8').match(/project\(\s*Stemista\s+VERSION\s+([\d.]+)/)?.[1]
if (cmakeVersion !== version) fail(`package.json is ${version} but plugin/CMakeLists.txt has VERSION ${cmakeVersion}`)
const PKG = join(ROOT, 'dist', `${NAME}-${version}-macOS.pkg`)
// The build number goes in each component package's version too, so the receipts say which build
// is installed (pkgutil --pkg-info com.stepista.stemista.pkg.app) and a later .pkg is a newer one.
const id = buildId()
const pkgVersion = `${version}.${id.number}`
console.log(`${NAME} ${id.label} -> ${PKG}`)
console.log(
  signing
    ? `Signed build: bundles with "${app}", the .pkg with "${installer}", notarized with the profile ${notary}`
    : `Unsigned build: ${SIGNING.join(', ')} are not set (docs/installer.md, "Signing and notarizing for distribution")`,
)

step('Tests')
run('npm', ['run', '--silent', 'bridge:test'])
run('npm', ['run', '--silent', 'installer:test'])

step('UI and universal plugin')
run('node', [join(ROOT, 'plugin/scripts/build-plugin.mjs'), '--universal', '--ui'])
// The placeholder page is an index.html too, so compare against the real UI build.
const ui = readFileSync(join(ROOT, 'ui/dist/index.html'))
for (const c of COMPONENTS.filter((c) => c.kind === 'bundle'))
  if (!readFileSync(join(c.source, 'Contents/Resources/webapp/index.html')).equals(ui)) fail(`${c.payload} does not carry ui/dist`)

step(`uv ${UV_VERSION}, universal`)
const uv = universalUv(DOWNLOADS)
console.log(`  ${uv}: ${execFileSync(uv, ['--version'], { encoding: 'utf8' }).trim()}`)

step('Component packages')
rmSync(STAGE, { recursive: true, force: true })
mkdirSync(join(STAGE, 'pkgs'), { recursive: true })
const helpers = readdirSync(join(INSTALLER, 'scripts')).filter((f) => f.endsWith('.sh'))
for (const c of COMPONENTS) {
  const root = join(STAGE, 'root', c.id)
  const scripts = join(STAGE, 'scripts', c.id)
  mkdirSync(root, { recursive: true })
  mkdirSync(scripts, { recursive: true })
  if (c.kind === 'bundle') {
    // ditto keeps a bundle's symlinks and signature intact.
    run('ditto', [c.source, join(root, c.payload)])
    if (signing) signBundle(join(root, c.payload), signing.app)
  } else if (c.kind === 'bridge') {
    cpSync(c.source, join(root, c.payload), { recursive: true, filter: (p) => !p.includes('__pycache__') })
  } else {
    console.log(`  staging the engine: engine/, a universal stemista-render and uv ${UV_VERSION}`)
    stageEngine(ROOT, root, uv, join(INSTALLER, 'licenses'))
    if (signing) for (const bin of files(join(root, c.payload)).filter(isMachO)) sign(bin, signing.app)
  }

  const hooks = ['preinstall', 'postinstall'].filter((h) => existsSync(join(INSTALLER, 'scripts', `${h}-${c.id}`)))
  for (const h of hooks) copyFileSync(join(INSTALLER, 'scripts', `${h}-${c.id}`), join(scripts, h))
  for (const f of helpers) copyFileSync(join(INSTALLER, 'scripts', f), join(scripts, f))
  for (const f of readdirSync(scripts)) chmodSync(join(scripts, f), 0o755)

  const args = ['--root', root, '--install-location', c.location, '--scripts', scripts, '--identifier', pkgId(c), '--version', pkgVersion]
  if (c.kind === 'bundle') {
    // Installer moves a relocatable bundle to wherever it finds one with the same id, and older
    // pkgbuild versions mark bundles relocatable by default. The VST3, the AU and the app all share
    // com.stepista.stemista, so a VST3 could land on a development AU in ~/Library. Pin it off.
    // The preinstall has already removed what was there, so the version check goes too: running
    // an older .pkg installs that version.
    const plist = join(STAGE, `${c.id}.plist`)
    run('pkgbuild', ['--analyze', '--root', root, plist])
    const entries = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }))
    entries.forEach((_, i) => {
      run('plutil', ['-replace', `${i}.BundleIsRelocatable`, '-bool', 'NO', plist])
      run('plutil', ['-replace', `${i}.BundleIsVersionChecked`, '-bool', 'NO', plist])
    })
    args.push('--component-plist', plist)
  }
  run('pkgbuild', [...args, join(STAGE, 'pkgs', pkgFile(c))])
}

step('Product archive')
// The texts carry the visible name from shared/product.json.
const resources = join(STAGE, 'resources')
mkdirSync(resources, { recursive: true })
for (const f of readdirSync(join(INSTALLER, 'resources')))
  writeFileSync(join(resources, f), readFileSync(join(INSTALLER, 'resources', f), 'utf8').replaceAll('{name}', NAME))
const distribution = `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>${NAME} ${version} (${id.number})</title>
    <welcome file="welcome.txt" mime-type="text/plain"/>
    <readme file="readme.txt" mime-type="text/plain"/>
    <conclusion file="conclusion.txt" mime-type="text/plain"/>
    <options customize="always" require-scripts="false" hostArchitectures="arm64,x86_64"/>
    <domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
    <allowed-os-versions><os-version min="11.0"/></allowed-os-versions>
    <choices-outline>
${COMPONENTS.map((c) => `        <line choice="${c.id}"/>`).join('\n')}
    </choices-outline>
${COMPONENTS.map(
  (c) => `    <choice id="${c.id}" title="${c.title}" description="${c.description}" start_selected="true">
        <pkg-ref id="${pkgId(c)}"/>
    </choice>`,
).join('\n')}
${COMPONENTS.map((c) => `    <pkg-ref id="${pkgId(c)}" version="${pkgVersion}" onConclusion="none">${pkgFile(c)}</pkg-ref>`).join('\n')}
</installer-gui-script>
`
writeFileSync(join(STAGE, 'distribution.xml'), distribution)
mkdirSync(join(ROOT, 'dist'), { recursive: true })
rmSync(PKG, { force: true })
run('productbuild', [
  '--distribution', join(STAGE, 'distribution.xml'),
  '--resources', resources,
  '--package-path', join(STAGE, 'pkgs'),
  ...(signing ? ['--sign', signing.installer, '--timestamp'] : []),
  PKG,
])

const verify = (...args) => {
  try {
    run('node', [join(INSTALLER, 'verify-pkg.mjs'), PKG, ...args])
  } catch {
    rmSync(PKG, { force: true })
    fail('the .pkg failed its checks and was deleted')
  }
}
step('Check the .pkg')
verify()

if (signing) {
  step('Notarize')
  const submit = ['notarytool', 'submit', PKG, '--keychain-profile', signing.notary, '--wait', '--output-format', 'json']
  console.log(`  > xcrun ${submit.join(' ')}`)
  let result
  try {
    result = JSON.parse(execFileSync('xcrun', submit, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }))
  } catch (e) {
    try {
      result = JSON.parse(e.stdout)
    } catch {
      result = { status: `failed, notarytool exited ${e.status}` }
    }
  }
  if (result.status !== 'Accepted') {
    const log = result.id ? `\nDetails: xcrun notarytool log ${result.id} --keychain-profile ${signing.notary}` : ''
    fail(`notarization ${result.status}. ${PKG} is signed but not notarized.${log}`)
  }
  run('xcrun', ['stapler', 'staple', PKG])
  step('Check the signatures')
  verify('--signed')
}

console.log(`\n${PKG}  ${(statSync(PKG).size / 1024 / 1024).toFixed(1)} MB, ${signing ? 'signed, notarized and stapled' : 'unsigned'}\n`)
console.log(readFileSync(join(resources, 'conclusion.txt'), 'utf8'))
