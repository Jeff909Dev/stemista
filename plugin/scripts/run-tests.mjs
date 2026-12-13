#!/usr/bin/env node
// node plugin/scripts/run-tests.mjs: configure (once), build StemistaTests and run it.
// Extra arguments go to the binary as a name filter: `node plugin/scripts/run-tests.mjs stemPlayer`.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { buildId } from './build-id.mjs'

const PLUGIN_DIR = new URL('..', import.meta.url).pathname
const BUILD_DIR = join(PLUGIN_DIR, 'build')
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })

if (!existsSync(join(PLUGIN_DIR, 'JUCE/CMakeLists.txt'))) run('node', [join(PLUGIN_DIR, 'scripts/setup-juce.mjs')])
if (!existsSync(join(BUILD_DIR, 'CMakeCache.txt'))) {
  const id = buildId()
  run('cmake', ['-S', PLUGIN_DIR, '-B', BUILD_DIR, '-DCMAKE_BUILD_TYPE=Release', `-DSTEMISTA_BUILD_NUMBER=${id.number}`, `-DSTEMISTA_COMMIT=${id.commit}`])
}
run('cmake', ['--build', BUILD_DIR, '--config', 'Release', '--target', 'StemistaTests', '-j', String(cpus().length)])

const bin = join(BUILD_DIR, 'tests/StemistaTests')
try {
  run(bin, process.argv.slice(2))
} catch (e) {
  process.exit(e.status ?? 1)
}
