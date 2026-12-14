#!/usr/bin/env node
// npm run installer:win: the Windows installer, dist/Stemista-<version>-Windows.exe, with Inno Setup 6. Windows only.
//
//   node plugin/installer/win/build-installer.mjs [--prebuilt] [--no-tests]
//
// Runs the installer-script tests (tests/test-scripts.ps1), builds the UI, the plug-in and the engine's render tool
// (or, with --prebuilt, takes the VST3 and the Standalone in plugin/build/Stemista_artefacts/Release and the
// stemista-render.exe in engine/tools/render/build, as CI's plugin and engine jobs leave them), and stages in
// plugin/build/installer-win/stage:
//   - the VST3 bundle and the Standalone (Stemista.exe, WebView2Loader.dll, webapp\), checked to carry the web UI;
//   - the engine payload: engine\ as git tracks it, without its tests, e2e and eval folders, plus
//     tools\render\build\stemista-render.exe as the engine builds it (static C runtime, checked), and bin\uv.exe (the
//     pinned uv of ../uv.mjs for x86_64-pc-windows-msvc) with its licences;
//   - StemistaBridge without bytecode, the three install scripts, the texts Setup shows and LICENSE;
//   - vc_redist.x64.exe, Microsoft's Visual C++ runtime installer, checked to carry a valid Microsoft signature.
// Then ISCC compiles Stemista.iss into dist\. It never installs anything. ISCC comes from ISCC, or Inno Setup 6 in
// Program Files or in the user's programs (`choco install innosetup` or `winget install JRSoftware.InnoSetup`).
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NAME } from '../../scripts/product.mjs'
import { UV_VERSION, windowsUv } from '../uv.mjs'

const WIN = dirname(fileURLToPath(import.meta.url))
const INSTALLER = join(WIN, '..')
const ROOT = join(WIN, '../../..')
const BUILD = join(ROOT, 'plugin/build')
const ARTEFACTS = join(BUILD, 'Stemista_artefacts/Release')
const STAGE = join(BUILD, 'installer-win/stage')
const DOWNLOADS = join(BUILD, 'downloads')
const VC_REDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
/** engine/ folders that never ship on Windows (engine/eval is private and never in the public tree anyway). */
const ENGINE_SKIP = ['tests/', 'e2e/', 'eval/', 'tools/render/build/']

const args = process.argv.slice(2)
const prebuilt = args.includes('--prebuilt')
const tests = !args.includes('--no-tests')

const fail = (message) => {
  console.error(`\ninstaller: ${message}\n`)
  process.exit(1)
}
const run = (cmd, argv, options = {}) => {
  console.log(`  > ${cmd} ${argv.join(' ')}`)
  execFileSync(cmd, argv, { stdio: 'inherit', ...options })
}
const step = (title) => console.log(`\n=== ${title} ===\n`)
// Windows PowerShell 5.1, which every supported Windows has and which runs the install scripts. Without PowerShell
// 7's PSModulePath, which it would inherit from a PowerShell 7 shell and which keeps it from loading its own modules.
const { PSModulePath: _, ...windowsPowerShellEnv } = process.env
const powershell = (command) =>
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { encoding: 'utf8', env: windowsPowerShellEnv })
const psQuote = (s) => `'${s.replaceAll("'", "''")}'`

/** The DLLs a 64-bit Windows executable imports, from its PE import table. */
function peImports(file) {
  const b = readFileSync(file)
  const pe = b.readUInt32LE(0x3c)
  if (b.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error(`${file} is not a PE file`)
  const sections = b.readUInt16LE(pe + 6)
  const optional = pe + 24
  if (b.readUInt16LE(optional) !== 0x20b) throw new Error(`${file} is not a 64-bit PE file`)
  const table = optional + b.readUInt16LE(pe + 20)
  const offset = (rva) => {
    for (let i = 0; i < sections; i++) {
      const s = table + 40 * i
      const va = b.readUInt32LE(s + 12)
      if (rva >= va && rva < va + Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16))) return rva - va + b.readUInt32LE(s + 20)
    }
    throw new Error(`${file}: RVA ${rva} is in no section`)
  }
  const names = []
  const imports = b.readUInt32LE(optional + 112 + 8)  // data directory 1: the import table
  for (let d = imports && offset(imports); b.readUInt32LE(d + 12) !== 0; d += 20) {
    const at = offset(b.readUInt32LE(d + 12))
    names.push(b.toString('latin1', at, b.indexOf(0, at)))
  }
  return names
}

if (process.platform !== 'win32') fail('the Windows installer builds on Windows (npm run installer builds the macOS one)')

const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const cmakeVersion = readFileSync(join(ROOT, 'plugin/CMakeLists.txt'), 'utf8').match(/project\(\s*Stemista\s+VERSION\s+([\d.]+)/)?.[1]
if (cmakeVersion !== version) fail(`package.json is ${version} but plugin/CMakeLists.txt has VERSION ${cmakeVersion}`)
// The number of commits up to HEAD, as the plug-in's build id counts them (plugin/scripts/build-id.mjs).
const buildNumber = Number(execFileSync('git', ['-C', ROOT, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())
const EXE = join(ROOT, 'dist', `${NAME}-${version}-Windows.exe`)
console.log(`${NAME} ${version} (${buildNumber}) -> ${EXE}`)

if (tests) {
  step('Installer script tests')
  run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(WIN, 'tests/test-scripts.ps1')],
    { env: windowsPowerShellEnv })
}

if (!prebuilt) {
  step('UI and plug-in')
  run('npm', ['--prefix', 'ui', 'run', 'build'], { cwd: ROOT, shell: true })
  run('node', [join(ROOT, 'plugin/scripts/build-plugin.mjs')], { cwd: ROOT })
}

step('The plug-in')
const vst3 = join(ARTEFACTS, `VST3/${NAME}.vst3`)
const standalone = join(ARTEFACTS, 'Standalone')
const need = [
  join(vst3, `Contents/x86_64-win/${NAME}.vst3`),
  join(vst3, 'Contents/x86_64-win/WebView2Loader.dll'),
  join(vst3, 'Contents/Resources/webapp/index.html'),
  join(standalone, `${NAME}.exe`),
  join(standalone, 'WebView2Loader.dll'),
  join(standalone, 'webapp/index.html'),
]
const missing = need.filter((f) => !existsSync(f))
if (missing.length) fail(`the plug-in build lacks:\n  ${missing.join('\n  ')}\nBuild it (npm run plugin:full) or drop --prebuilt.`)
// The plug-in's own placeholder page is an index.html too: with ui/dist here, both copies must be that build.
const ui = join(ROOT, 'ui/dist/index.html')
if (existsSync(ui)) {
  for (const page of [need[2], need[5]])
    if (!readFileSync(page).equals(readFileSync(ui))) fail(`${page} is not ui/dist's index.html`)
}
for (const f of need) console.log(`  ${f}`)

step(`uv ${UV_VERSION} for x86_64-pc-windows-msvc`)
const uv = windowsUv(DOWNLOADS)
const uvVersion = execFileSync(uv, ['--version'], { encoding: 'utf8' }).trim()
if (!uvVersion.startsWith(`uv ${UV_VERSION}`)) fail(`${uv} says "${uvVersion}"`)
console.log(`  ${uv}: ${uvVersion}`)

step('Microsoft Visual C++ runtime installer')
const redist = join(DOWNLOADS, 'vc_redist.x64.exe')
const signature = (file) =>
  JSON.parse(powershell(`$s = Get-AuthenticodeSignature -LiteralPath ${psQuote(file)}; ` +
    `[pscustomobject]@{ status = [string]$s.Status; signer = [string]$s.SignerCertificate.Subject; ` +
    `version = [string](Get-Item -LiteralPath ${psQuote(file)}).VersionInfo.FileVersion } | ConvertTo-Json -Compress`))
const trusted = (s) => s.status === 'Valid' && /(^|, )O=Microsoft Corporation(,|$)/.test(s.signer) && /^14\.\d+\.\d+/.test(s.version)
let vc = existsSync(redist) ? signature(redist) : null
if (!vc || !trusted(vc)) {
  mkdirSync(DOWNLOADS, { recursive: true })
  console.log(`  downloading ${VC_REDIST_URL}`)
  run('curl', ['-fsSL', '--retry', '3', '-o', `${redist}.part`, VC_REDIST_URL])
  vc = signature(`${redist}.part`)
  if (!trusted(vc)) {
    rmSync(`${redist}.part`, { force: true })
    fail(`vc_redist.x64.exe is not Microsoft's: ${JSON.stringify(vc)}`)
  }
  rmSync(redist, { force: true })
  copyFileSync(`${redist}.part`, redist)
  rmSync(`${redist}.part`, { force: true })
}
const [vcMajor, vcMinor, vcBuild] = vc.version.split('.').map(Number)
console.log(`  ${redist}: ${vc.version}, signed by ${vc.signer}`)

step('Stage')
rmSync(STAGE, { recursive: true, force: true })
mkdirSync(STAGE, { recursive: true })
// The VST3 bundle and the Standalone, as the plug-in build left them.
cpSync(vst3, join(STAGE, `VST3/${NAME}.vst3`), { recursive: true })
for (const f of [`${NAME}.exe`, 'WebView2Loader.dll']) {
  mkdirSync(join(STAGE, 'Standalone'), { recursive: true })
  copyFileSync(join(standalone, f), join(STAGE, 'Standalone', f))
}
cpSync(join(standalone, 'webapp'), join(STAGE, 'Standalone/webapp'), { recursive: true })

// The engine: git's files, so nothing a checkout grew (a .venv, models, caches) can ship.
const engine = join(STAGE, 'engine')
const tracked = execFileSync('git', ['-C', join(ROOT, 'engine'), 'ls-files', '-z', '--', '.'], { encoding: 'utf8' })
  .split('\0').filter(Boolean)
  .filter((f) => !ENGINE_SKIP.some((p) => f.startsWith(p)) && !f.split('/').includes('__pycache__'))
for (const f of tracked) {
  mkdirSync(dirname(join(engine, f)), { recursive: true })
  copyFileSync(join(ROOT, 'engine', f), join(engine, f))
}
console.log(`  engine: ${tracked.length} files from git`)
// stemista-render.exe as the engine builds it and its tests run it (engine/src/stemista_engine/tool.py: clang++ with
// the C runtime linked in). --prebuilt takes the one in engine/tools/render/build, where CI puts the engine job's
// artifact; otherwise the engine builds it (a no-op when it is current).
const built = join(ROOT, 'engine/tools/render/build/stemista-render.exe')
if (!prebuilt) run('uv', ['run', '--directory', 'engine', '--frozen', '--extra', 'cpu', 'python', '-m', 'stemista_engine.tool', 'build'], { cwd: ROOT })
if (!existsSync(built)) fail(`no ${built}: build it with uv run --directory engine --extra cpu python -m stemista_engine.tool build, or drop --prebuilt`)
// The static C runtime: a dynamic one would import vcruntime140, msvcp140 or the api-ms-win-crt-* forwarders.
const dlls = peImports(built)
console.log(`  ${built} imports ${dlls.join(', ')}`)
const crt = dlls.filter((d) => /^(vcruntime|msvcp|ucrtbase|api-ms-win-crt-)/i.test(d))
if (crt.length) fail(`${built} links the C runtime dynamically (${crt.join(', ')}); it must be built with the static one`)
const renderExe = join(engine, 'tools/render/build/stemista-render.exe')
mkdirSync(dirname(renderExe), { recursive: true })
copyFileSync(built, renderExe)
const usage = spawnSync(renderExe, [], { encoding: 'utf8' })
if (!`${usage.stdout}${usage.stderr}`.includes('usage: stemista-render')) fail(`stemista-render.exe does not run: ${usage.error?.message ?? usage.stderr}`)
console.log(`  ${renderExe} runs`)
mkdirSync(join(engine, 'bin'), { recursive: true })
copyFileSync(uv, join(engine, 'bin/uv.exe'))
for (const name of ['uv-LICENSE-MIT.txt', 'uv-LICENSE-APACHE.txt']) copyFileSync(join(INSTALLER, 'licenses', name), join(engine, 'bin', name))

// The bridge, without bytecode: Live compiles its own.
cpSync(join(ROOT, 'plugin/bridge/StemistaBridge'), join(STAGE, 'StemistaBridge'), { recursive: true, filter: (p) => basename(p) !== '__pycache__' && !p.endsWith('.pyc') })

mkdirSync(join(STAGE, 'scripts'), { recursive: true })
for (const f of ['install-engine.ps1', 'install-bridge.ps1', 'stop-engine.ps1']) copyFileSync(join(WIN, f), join(STAGE, 'scripts', f))
copyFileSync(redist, join(STAGE, 'vc_redist.x64.exe'))
// The texts carry the visible name from shared/product.json; Setup shows them as Windows text, with CRLF.
const crlf = (text) => text.replace(/\r?\n/g, '\r\n')
for (const f of ['before.txt', 'after.txt'])
  writeFileSync(join(STAGE, f), crlf(readFileSync(join(WIN, 'resources', f), 'utf8').replaceAll('{name}', NAME)))
writeFileSync(join(STAGE, 'LICENSE.txt'), crlf(readFileSync(join(ROOT, 'LICENSE'), 'utf8')))

step('Inno Setup')
const candidates = [
  process.env.ISCC,
  process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Inno Setup 6/ISCC.exe'),
  process.env.ProgramFiles && join(process.env.ProgramFiles, 'Inno Setup 6/ISCC.exe'),
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs/Inno Setup 6/ISCC.exe'),
].filter(Boolean)
const iscc = candidates.find((f) => existsSync(f))
if (!iscc) fail(`no Inno Setup 6 (looked for ${candidates.join(', ')}). Install it with choco install innosetup, or set ISCC.`)
mkdirSync(join(ROOT, 'dist'), { recursive: true })
rmSync(EXE, { force: true })
run(iscc, ['/Qp', `/DAppName=${NAME}`, `/DAppVersion=${version}`, `/DBuildNumber=${buildNumber}`, `/DStage=${STAGE}`, `/DOutputDir=${join(ROOT, 'dist')}`,
  `/DVCMajor=${vcMajor}`, `/DVCMinor=${vcMinor}`, `/DVCBuild=${vcBuild}`, join(WIN, 'Stemista.iss')])
if (!existsSync(EXE)) fail(`ISCC did not write ${EXE}`)

console.log(`\n${EXE}  ${(statSync(EXE).size / 1024 / 1024).toFixed(1)} MB, unsigned\n`)
