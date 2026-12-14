// The uv the installer ships (Astral's, MIT or Apache-2.0): the engine's postinstall creates the
// engine's environment with it (scripts/install-engine.sh). Pinned to the uv that wrote
// engine/uv.lock. build-installer.mjs downloads both macOS builds from the GitHub release, checks
// each against the sha256 below, joins them into one universal binary and caches the lot in
// plugin/build-universal/downloads (ignored by git), so a rebuild downloads nothing. The Windows
// installer (win/build-installer.mjs) ships the same version's x86_64-pc-windows-msvc build.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const UV_VERSION = '0.10.10'

/** The release's own .sha256 files for each build, copied when the version was pinned. */
const BUILDS = {
  aarch64: '8a09f0ef51ee7f7170731b4cb8bde5bf9ba6da5304f49a7df6cdab42a1f37b5d',
  x86_64: 'dd18420591d625f9b4ca2b57a7a6fe3cce43910f02e02d90e47a4101428de14a',
}

/** The Windows build, from the release's uv-x86_64-pc-windows-msvc.zip.sha256. */
const WINDOWS_ZIP = 'uv-x86_64-pc-windows-msvc.zip'
const WINDOWS_SHA256 = 'd31a30f1dfb96e630a08d5a9b3f3f551254b7ed6e9b7e495f46a4232661c7252'

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Downloads a release asset of the pinned uv into `file`, unless it is there with the pinned sha256. */
function download(name, file, want) {
  if (existsSync(file) && sha256(file) === want) return file
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${name}`
  console.log(`  downloading ${url}`)
  execFileSync('curl', ['-fsSL', '--retry', '3', '-o', `${file}.part`, url], { stdio: 'inherit' })
  const got = sha256(`${file}.part`)
  if (got !== want) {
    rmSync(`${file}.part`, { force: true })
    throw new Error(`${name} has sha256 ${got}, uv ${UV_VERSION}'s is ${want}`)
  }
  renameSync(`${file}.part`, file)
  return file
}

/** uv.exe for x86_64 Windows in `cache`, downloaded and checked first when it is not there yet. */
export function windowsUv(cache) {
  const out = join(cache, `uv-${UV_VERSION}-windows`, 'uv.exe')
  if (existsSync(out)) return out
  mkdirSync(cache, { recursive: true })
  const zip = download(WINDOWS_ZIP, join(cache, `uv-${UV_VERSION}-${WINDOWS_ZIP}`), WINDOWS_SHA256)
  const dir = mkdtempSync(join(cache, 'uv-'))
  // Windows' own tar is bsdtar and reads a zip; the GNU tar that Git for Windows puts on the PATH does not.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  execFileSync(tar, ['-xf', zip, '-C', dir])
  mkdirSync(join(out, '..'), { recursive: true })
  renameSync(join(dir, 'uv.exe'), out)
  rmSync(dir, { recursive: true, force: true })
  return out
}

/** The universal uv in `cache`, downloaded and checked first when it is not there yet. */
export function universalUv(cache) {
  const out = join(cache, `uv-${UV_VERSION}-universal`, 'uv')
  if (existsSync(out)) return out
  mkdirSync(cache, { recursive: true })
  const slices = []
  for (const [arch, want] of Object.entries(BUILDS)) {
    const name = `uv-${arch}-apple-darwin.tar.gz`
    const tarball = download(name, join(cache, `uv-${UV_VERSION}-${name}`), want)
    const dir = mkdtempSync(join(cache, 'uv-'))
    execFileSync('tar', ['-xzf', tarball, '-C', dir])
    slices.push({ dir, bin: join(dir, `uv-${arch}-apple-darwin`, 'uv') })
  }
  mkdirSync(join(out, '..'), { recursive: true })
  execFileSync('lipo', ['-create', ...slices.map((s) => s.bin), '-output', out])
  // lipo keeps each slice's signature; one over the whole file keeps arm64 happy whatever lipo did.
  execFileSync('codesign', ['--force', '--sign', '-', out])
  for (const s of slices) rmSync(s.dir, { recursive: true, force: true })
  const version = execFileSync(out, ['--version'], { encoding: 'utf8' }).trim()
  if (!version.startsWith(`uv ${UV_VERSION}`)) throw new Error(`the universal uv says "${version}"`)
  return out
}
