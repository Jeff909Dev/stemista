#!/usr/bin/env node
// node plugin/scripts/run-tests.mjs: configure (once), build StemistaTests and run it.
// Extra arguments go to the binary as a name filter: `node plugin/scripts/run-tests.mjs stemPlayer`.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { PLUGIN, buildDir, configureArgs, tool } from './artefacts.mjs'
import { buildId } from './build-id.mjs'

const BUILD_DIR = buildDir(false)
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })

if (!existsSync(join(PLUGIN, 'JUCE/CMakeLists.txt'))) run('node', [join(PLUGIN, 'scripts/setup-juce.mjs')])
if (!existsSync(join(BUILD_DIR, 'CMakeCache.txt'))) run('cmake', configureArgs({ id: buildId() }))
run('cmake', ['--build', BUILD_DIR, '--config', 'Release', '--target', 'StemistaTests', '-j', String(cpus().length)])

try {
  run(tool('tests', 'StemistaTests'), process.argv.slice(2))
} catch (e) {
  process.exit(e.status ?? 1)
}
