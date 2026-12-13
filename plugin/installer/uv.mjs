// The uv the installer ships (Astral's, MIT or Apache-2.0): the engine's postinstall creates the
// engine's environment with it (scripts/install-engine.sh). Pinned to the uv that wrote
// engine/uv.lock. build-installer.mjs downloads both macOS builds from the GitHub release, checks
// each against the sha256 below, joins them into one universal binary and caches the lot in
// plugin/build-universal/downloads (ignored by git), so a rebuild downloads nothing.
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

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** The universal uv in `cache`, downloaded and checked first when it is not there yet. */
export function universalUv(cache) {
  const out = join(cache, `uv-${UV_VERSION}-universal`, 'uv')
  if (existsSync(out)) return out
  mkdirSync(cache, { recursive: true })
  const slices = []
  for (const [arch, want] of Object.entries(BUILDS)) {
    const name = `uv-${arch}-apple-darwin.tar.gz`
    const tarball = join(cache, `uv-${UV_VERSION}-${name}`)
    if (!existsSync(tarball) || sha256(tarball) !== want) {
      const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${name}`
      console.log(`  downloading ${url}`)
      execFileSync('curl', ['-fsSL', '--retry', '3', '-o', `${tarball}.part`, url], { stdio: 'inherit' })
      const got = sha256(`${tarball}.part`)
      if (got !== want) {
        rmSync(`${tarball}.part`, { force: true })
        throw new Error(`${name} has sha256 ${got}, uv ${UV_VERSION}'s is ${want}`)
      }
      renameSync(`${tarball}.part`, tarball)
    }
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
