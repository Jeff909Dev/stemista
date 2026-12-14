#!/usr/bin/env node
// Prints the audio buses of the built (or a given) VST3 as a VST3 host reads them through the SDK,
// and fails unless it is an instrument with one stereo main output and no audio input: what Live
// lists under Instruments and gives a stereo track.
//
//   node plugin/scripts/vst3-buses.mjs [path/to/<name>.vst3]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { cpus, tmpdir } from 'node:os'
import { WIN, buildDir, bundles, tool } from './artefacts.mjs'

const vst3 = process.argv[2] ?? bundles(false, 'Release').vst3
if (!existsSync(vst3)) {
  console.error(`no VST3 at ${vst3}: run \`node plugin/scripts/build-plugin.mjs\` first`)
  process.exit(1)
}
// The CMake target StemistaVst3Buses, in the tree build-plugin.mjs configured.
execFileSync('cmake', ['--build', buildDir(false), '--config', 'Release', '--target', 'StemistaVst3Buses', '--parallel', String(cpus().length)], { stdio: 'inherit' })
const bin = tool('tools', 'StemistaVst3Buses')
// The plugin it loads writes its log in the home folder: a scratch home takes it, then goes.
const home = mkdtempSync(join(tmpdir(), 'stemista-vst3-buses-'))
let report
try {
  report = execFileSync(bin, [vst3], { encoding: 'utf8', env: { ...process.env, CFFIXED_USER_HOME: home, ...(WIN ? { STEMISTA_HOME: home } : {}) } })
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.stdout.write(report)
const problems = []
if (/input bus/.test(report)) problems.push('it declares an audio input')
if (!/output bus 0 "Output": 2 channels, main, active by default/.test(report)) problems.push('its first output is not a stereo main "Output" active by default')
if ((report.match(/output bus/g) ?? []).length !== 1) problems.push('it declares more than one output')
if (!/subcategories: .*Instrument/.test(report)) problems.push('it is not in the Instrument subcategory')
if (problems.length) {
  console.error(`not the instrument Live expects: ${problems.join('; ')}`)
  process.exit(1)
}
console.log('ok: an instrument, one stereo main output, no audio input')
