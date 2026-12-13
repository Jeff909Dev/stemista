// The engine payload, staged for pkgbuild: engine/ as it is in git (no .venv, no e2e/out, no caches,
// no development build of the render tool), the stemista-render this build compiles for arm64 and
// x86_64, and the pinned uv in bin/ with its licences. Postinstall makes the environment from it
// (scripts/install-engine.sh); the engine runs from it, editable, so tool.py finds the render tool
// at tools/render/build/stemista-render as in a checkout.
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'

/** Paths from engine/ that never ship, and names that never ship anywhere in it. */
const SKIP_PATHS = ['.venv', 'e2e/out', 'tools/render/build']
const SKIP_NAMES = new Set(['__pycache__', '.pytest_cache', '.ruff_cache', '.mypy_cache', '.DS_Store'])

export const skipped = (engine, path) => {
  const rel = relative(engine, path).split(sep).join('/')
  return SKIP_PATHS.some((p) => rel === p || rel.startsWith(`${p}/`)) || SKIP_NAMES.has(basename(path)) || path.endsWith('.pyc')
}

/** Compiles engine/tools/render/render.cpp for both architectures, macOS 11 and later, as tool.py does. */
export function buildRender(engine, out) {
  const render = join(engine, 'tools/render')
  mkdirSync(join(out, '..'), { recursive: true })
  execFileSync('clang++', ['-std=c++17', '-O3', '-DNDEBUG', '-I', join(render, 'third_party'), '-DSIGNALSMITH_USE_ACCELERATE',
    '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=11.0', join(render, 'render.cpp'), '-framework', 'Accelerate', '-o', out],
  { stdio: 'inherit' })
  // The linker signs only the arm64 slice (ad-hoc); this signs both. A signed build re-signs it.
  execFileSync('codesign', ['--force', '--sign', '-', out])
  const archs = execFileSync('lipo', ['-archs', out], { encoding: 'utf8' }).trim()
  if (archs !== 'x86_64 arm64' && archs !== 'arm64 x86_64') throw new Error(`stemista-render has ${archs}`)
  return out
}

/** The engine payload folder in `stage`: what lands in /Library/Application Support/Stemista/engine. */
export function stageEngine(root, stage, uv, licenses) {
  const engine = join(root, 'engine')
  const dest = join(stage, 'engine')
  rmSync(dest, { recursive: true, force: true })
  cpSync(engine, dest, { recursive: true, filter: (p) => !skipped(engine, p) })
  buildRender(engine, join(dest, 'tools/render/build/stemista-render'))
  mkdirSync(join(dest, 'bin'), { recursive: true })
  copyFileSync(uv, join(dest, 'bin/uv'))
  chmodSync(join(dest, 'bin/uv'), 0o755)
  for (const name of ['uv-LICENSE-MIT.txt', 'uv-LICENSE-APACHE.txt']) copyFileSync(join(licenses, name), join(dest, 'bin', name))
  return dest
}
