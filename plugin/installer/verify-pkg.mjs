#!/usr/bin/env node
// Usage: node plugin/installer/verify-pkg.mjs <pkg> [--signed] [--keep]
//
// Expands the installer and checks what it would install, without installing it: both slices in
// every binary, a valid signature on every bundle, the web UI inside each bundle, the build id of
// this checkout's HEAD in every bundle (build-id.mjs), the bridge files and their BRIDGE_VERSION,
// the engine payload (its source and this checkout's uv.lock, no environment or caches, a universal
// stemista-render that runs, the pinned universal uv), and the syntax of every install script.
// `npm run installer` runs it on each build, so the .pkg it checks is the one this checkout just
// built. Exits 1 if any check fails.
// --signed adds the checks of a notarized build: a Developer ID Application signature with the
// hardened runtime and a secure timestamp on every bundle and engine binary, a Developer ID
// Installer signature on the .pkg, its stapled ticket, and Gatekeeper (spctl) accepting the .pkg and
// every bundle. The expanded copy goes to a fresh folder under $TMPDIR; --keep leaves it there.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PLUGIN } from '../scripts/artefacts.mjs'
import { buildId, commitCount } from '../scripts/build-id.mjs'
import { COMPONENTS, pkgFile } from './components.mjs'
import { skipped } from './engine.mjs'
import { files, isMachO } from './macho.mjs'
import { UV_VERSION } from './uv.mjs'

const pkg = process.argv[2]
if (!pkg || !existsSync(pkg)) {
  console.error('usage: verify-pkg.mjs <pkg> [--signed] [--keep]')
  process.exit(2)
}
const SIGNED = process.argv.includes('--signed')
const ROOT = join(PLUGIN, '..')
const work = mkdtempSync(join(tmpdir(), 'stemista-pkg-'))
const expanded = join(work, 'expanded')

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const results = []
const check = (name, fn) => {
  try {
    results.push({ ok: true, name, detail: fn() ?? '' })
  } catch (e) {
    results.push({ ok: false, name, detail: String(e.stderr || e.message).trim() })
  }
}

// Signed by a Developer ID Application certificate that Apple issued: Apple's anchor, the Developer
// ID intermediate and the Developer ID Application leaf, by their certificate extensions.
const DEVELOPER_ID =
  'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
// codesign -dvv, spctl and stapler report on stderr.
const report = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' })
  return { ok: r.status === 0, text: `${r.stdout}${r.stderr}`.trim() }
}
const gatekeeper = (type, path) => {
  const { ok, text } = report('spctl', ['--assess', '-vv', '--type', type, path])
  if (!ok || !text.includes('source=Notarized Developer ID')) throw new Error(text.split('\n').join(' | '))
  return text.match(/source=.*/)[0]
}
const bothSlices = (bin) => {
  const archs = sh('lipo', ['-archs', bin]).trim()
  const missing = ['arm64', 'x86_64'].filter((a) => !archs.split(' ').includes(a))
  if (missing.length) throw new Error(`missing ${missing.join(', ')} (has ${archs})`)
  return archs
}
// The signature checks of a notarized build, on one binary.
const signedChecks = (id, label, bin) => {
  const signature = report('codesign', ['-dvv', bin]).text
  check(`${id}: hardened runtime ${label}`, () => {
    const flags = signature.match(/^CodeDirectory .*flags=\S+/m)?.[0] ?? signature
    if (!/flags=0x[0-9a-f]+\([^)]*\bruntime\b/.test(flags)) throw new Error(flags)
  })
  check(`${id}: secure timestamp ${label}`, () => {
    const timestamp = signature.match(/^Timestamp=.*/m)?.[0]
    if (!timestamp) throw new Error(signature.match(/^Signed Time=.*/m)?.[0] ?? 'no Timestamp in codesign -dvv')
    return timestamp
  })
}

// The bridge this checkout ships, by the version in its source. The engine takes it: it is the
// oldest bridge the engine works with (shared/contract.ts), or a later patch of that one.
const versionIn = (file, pattern) => readFileSync(file, 'utf8').match(pattern)?.[1]
const PY_VERSION = /^BRIDGE_VERSION = "([^"]+)"$/m
const BRIDGE_VERSION = versionIn(join(PLUGIN, 'bridge/StemistaBridge/__init__.py'), PY_VERSION)
/** True when version is minimum or a later patch of it: "0.1.1" over "0.1.0", never "0.2.0" or "0.0.9". */
const samePatchOrLater = (version, minimum) => {
  const [have, want] = [version, minimum].map((v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? '')?.slice(1).map(Number))
  return Boolean(have && want) && have[0] === want[0] && have[1] === want[1] && have[2] >= want[2]
}
check(`bridge: BRIDGE_VERSION ${BRIDGE_VERSION} in its source, the one in shared/contract.ts or a later patch of it`, () => {
  const contract = versionIn(join(ROOT, 'shared/contract.ts'), /^export const BRIDGE_VERSION = "([^"]+)";$/m)
  if (!samePatchOrLater(BRIDGE_VERSION, contract))
    throw new Error(`plugin/bridge/StemistaBridge/__init__.py has ${BRIDGE_VERSION}, shared/contract.ts has ${contract}`)
})

// The build this checkout makes (build-id.mjs): every bundle must say it, in its Info.plist and in the
// code that hands it to the page. The number must be the commits up to the commit it names.
const BUILD = buildId()
check(`build ${BUILD.label}: its number counts the commits up to ${BUILD.commit}`, () => {
  const counted = commitCount(BUILD.commit.replace(/-dirty$/, ''))
  if (counted !== BUILD.number) throw new Error(`${counted} commits up to ${BUILD.commit}`)
})
const plistValue = (plist, key) => sh('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist]).trim()
/** The AU version code of "1.0.0": major << 16 | minor << 8 | patch, each part under 256. */
const auVersionCode = (version) => {
  const parts = version.split('.').map(Number)
  if (parts.length !== 3 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) throw new Error(`${version} has no AU version code`)
  return (parts[0] << 16) | (parts[1] << 8) | parts[2]
}

check('installer -pkginfo', () => sh('installer', ['-pkginfo', '-pkg', pkg]).trim().split('\n').join(' | '))
check('installer -dominfo', () => sh('installer', ['-dominfo', '-pkg', pkg]).trim().split('\n').join(' | '))
check('pkgutil --expand-full', () => void sh('pkgutil', ['--expand-full', pkg, expanded]))

for (const c of COMPONENTS) {
  const dir = join(expanded, pkgFile(c))
  const payload = join(dir, 'Payload', c.payload)
  check(`${c.id}: payload ${c.payload}`, () => void statSync(payload))
  if (!existsSync(payload)) continue

  if (c.kind === 'bundle') {
    const binaries = files(payload).filter(isMachO)
    check(`${c.id}: has binaries`, () => {
      if (!binaries.length) throw new Error('no Mach-O file in the bundle')
      return binaries.length
    })
    for (const bin of binaries) check(`${c.id}: lipo -archs ${relative(payload, bin)}`, () => bothSlices(bin))
    check(`${c.id}: codesign --verify --deep --strict`, () => void sh('codesign', ['--verify', '--deep', '--strict', payload]))
    check(`${c.id}: webapp/index.html, the built UI`, () => {
      const page = readFileSync(join(payload, 'Contents/Resources/webapp/index.html'), 'utf8')
      if (page.includes('%PRODUCT_NAME%') || page.includes('Placeholder page')) throw new Error('the placeholder page, not ui/dist')
      return `${page.length} bytes`
    })
    const plist = join(payload, 'Contents/Info.plist')
    check(`${c.id}: Info.plist says build ${BUILD.label}`, () => {
      const found = `${plistValue(plist, 'CFBundleShortVersionString')} (${plistValue(plist, 'CFBundleVersion')}) · ${plistValue(plist, 'StemistaCommit')}`
      if (found !== BUILD.label) throw new Error(`the bundle is ${found}`)
    })
    check(`${c.id}: each slice of the executable carries ${BUILD.commit}`, () => {
      const main = join(payload, 'Contents/MacOS', plistValue(plist, 'CFBundleExecutable'))
      const slices = sh('lipo', ['-archs', main]).trim().split(' ')
      for (const arch of slices) {
        const thin = join(work, `${c.id}-${arch}`)
        sh('lipo', [main, '-thin', arch, '-output', thin])
        if (!readFileSync(thin).includes(`${BUILD.commit}\0`)) throw new Error(`the ${arch} slice does not`)
      }
      return slices.join(', ')
    })
    check(`${c.id}: its preinstall removes the previous ${c.payload}`, () => {
      if (!readFileSync(join(dir, 'Scripts/preinstall'), 'utf8').includes(`/${c.payload}"`)) throw new Error(`Scripts/preinstall never names ${c.payload}`)
    })
    if (c.id === 'au')
      check(`au: AudioComponents version is ${BUILD.version}'s AU code, whatever the build number`, () => {
        const code = Number(plistValue(plist, 'AudioComponents:0:version'))
        if (code !== auVersionCode(BUILD.version)) throw new Error(`AudioComponents version ${code}, ${BUILD.version} is ${auVersionCode(BUILD.version)}`)
        return `0x${code.toString(16)}`
      })
    if (c.id === 'app')
      check('app: icon', () => {
        const name = plistValue(plist, 'CFBundleIconFile')
        const icns = join(payload, 'Contents/Resources', name.endsWith('.icns') ? name : `${name}.icns`)
        return `${name} (${statSync(icns).size} bytes)`
      })
    if (SIGNED) {
      check(`${c.id}: Developer ID Application`, () => {
        sh('codesign', ['--verify', '--strict', '-R', `=${DEVELOPER_ID}`, payload])
        return report('codesign', ['-dvv', payload]).text.match(/^Authority=.*/m)[0]
      })
      for (const bin of binaries) signedChecks(c.id, relative(payload, bin), bin)
      check(`${c.id}: spctl --assess`, () => gatekeeper(c.id === 'app' ? 'execute' : 'install', payload))
    }
  } else if (c.kind === 'bridge') {
    check(`${c.id}: bridge files`, () => {
      const list = files(payload).map((f) => relative(payload, f))
      if (!list.includes('__init__.py')) throw new Error(`no __init__.py in ${list.join(', ')}`)
      if (list.some((f) => f.includes('__pycache__'))) throw new Error(`__pycache__ shipped: ${list.join(', ')}`)
      return list.join(', ')
    })
    check(`${c.id}: BRIDGE_VERSION ${BRIDGE_VERSION}`, () => {
      const shipped = versionIn(join(payload, '__init__.py'), PY_VERSION)
      if (shipped !== BRIDGE_VERSION) throw new Error(`the payload has ${shipped}`)
    })
  } else {
    const list = files(payload)
    check(`${c.id}: the engine's source`, () => {
      const need = ['pyproject.toml', 'uv.lock', 'src/stemista_engine/__main__.py', 'src/stemista_engine/server.py',
        'src/stemista_engine/launch.py', 'src/stemista_engine/tool.py', 'src/stemista_engine/audio.py']
      const missing = need.filter((f) => !existsSync(join(payload, f)))
      if (missing.length) throw new Error(`missing ${missing.join(', ')}`)
      return `${list.length} files`
    })
    check(`${c.id}: no environment, outputs or caches`, () => {
      const extra = list.filter((f) => skipped(payload, f) && !f.endsWith('tools/render/build/stemista-render'))
      if (extra.length) throw new Error(extra.slice(0, 5).map((f) => relative(payload, f)).join(', '))
    })
    check(`${c.id}: this checkout's uv.lock`, () => {
      if (!readFileSync(join(payload, 'uv.lock')).equals(readFileSync(join(ROOT, 'engine/uv.lock')))) throw new Error('engine/uv.lock differs')
    })
    check(`${c.id}: its environment brings ffmpeg and deno (no Homebrew on a new Mac)`, () => {
      const project = readFileSync(join(payload, 'pyproject.toml'), 'utf8')
      if (!project.includes('"imageio-ffmpeg') || !/"yt-dlp\[[^\]]*\bdeno\b/.test(project)) throw new Error('pyproject.toml lacks imageio-ffmpeg or yt-dlp[deno]')
    })
    const render = join(payload, 'tools/render/build/stemista-render')
    check(`${c.id}: stemista-render, universal`, () => bothSlices(render))
    check(`${c.id}: stemista-render runs`, () => {
      const r = spawnSync(render, [], { encoding: 'utf8' })
      if (!`${r.stdout}${r.stderr}`.includes('usage: stemista-render')) throw new Error(r.error?.message ?? `${r.stdout}${r.stderr}`)
    })
    const uv = join(payload, 'bin/uv')
    check(`${c.id}: uv, universal`, () => bothSlices(uv))
    check(`${c.id}: uv ${UV_VERSION}`, () => {
      const said = sh(uv, ['--version']).trim()
      if (!said.startsWith(`uv ${UV_VERSION}`)) throw new Error(said)
      return said
    })
    check(`${c.id}: uv's licences`, () => {
      for (const f of ['uv-LICENSE-MIT.txt', 'uv-LICENSE-APACHE.txt']) statSync(join(payload, 'bin', f))
    })
    for (const bin of list.filter(isMachO)) {
      check(`${c.id}: codesign --verify ${relative(payload, bin)}`, () => void sh('codesign', ['--verify', '--strict', bin]))
      if (SIGNED) {
        check(`${c.id}: Developer ID Application ${relative(payload, bin)}`, () => void sh('codesign', ['--verify', '--strict', '-R', `=${DEVELOPER_ID}`, bin]))
        signedChecks(c.id, relative(payload, bin), bin)
      }
    }
    check(`${c.id}: its postinstall sets the engine up as the console user`, () => {
      const post = readFileSync(join(dir, 'Scripts/postinstall'), 'utf8')
      if (!post.includes('install-engine.sh') || !existsSync(join(dir, 'Scripts/install-engine.sh'))) throw new Error('no install-engine.sh')
    })
  }

  for (const script of files(join(dir, 'Scripts'))) {
    const shell = readFileSync(script, 'utf8').startsWith('#!/bin/bash') ? 'bash' : 'sh'
    check(`${c.id}: ${shell} -n Scripts/${relative(join(dir, 'Scripts'), script)}`, () => void sh(shell, ['-n', script]))
  }
}

if (SIGNED) {
  check('pkgutil --check-signature: Developer ID Installer', () => {
    const { text } = report('pkgutil', ['--check-signature', pkg])
    const lines = ['Status: signed by a developer certificate issued by Apple for distribution', 'Signed with a trusted timestamp', '1. Developer ID Installer: ']
    if (!lines.every((l) => text.includes(l))) throw new Error(text.split('\n').slice(1, 6).map((l) => l.trim()).join(' | '))
    return text.match(/1\. (.*)/)[1]
  })
  check('stapler validate', () => {
    const { ok, text } = report('xcrun', ['stapler', 'validate', pkg])
    if (!ok) throw new Error(`no stapled ticket: ${text.split('\n').join(' | ')}`)
  })
  check('spctl --assess --type install', () => gatekeeper('install', pkg))
}

for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.detail === '' ? '' : `  (${r.detail})`}`)
let signature
try {
  signature = sh('pkgutil', ['--check-signature', pkg])
} catch (e) {
  signature = String(e.stdout || e.message)
}
console.log(`info  pkgutil --check-signature: ${signature.match(/Status: .*/)?.[0] ?? signature.trim()}`)

const failed = results.filter((r) => !r.ok).length
if (process.argv.includes('--keep') || failed) console.log(`\nExpanded copy: ${expanded}`)
else rmSync(work, { recursive: true, force: true })
console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nAll ${results.length} checks passed`)
process.exit(failed ? 1 : 0)
