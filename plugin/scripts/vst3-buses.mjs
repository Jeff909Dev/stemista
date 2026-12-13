#!/usr/bin/env node
// Prints the audio buses of the built (or a given) VST3 as a VST3 host reads them through the SDK,
// and fails unless it is an instrument with one stereo main output and no audio input: what Live
// lists under Instruments and gives a stereo track.
//
//   node plugin/scripts/vst3-buses.mjs [path/to/<name>.vst3]
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PLUGIN, bundles } from './artefacts.mjs'

const vst3 = process.argv[2] ?? bundles(false, 'Release').vst3
if (!existsSync(vst3)) {
  console.error(`no VST3 at ${vst3}: run \`node plugin/scripts/build-plugin.mjs\` first`)
  process.exit(1)
}
const sdk = join(PLUGIN, 'JUCE/modules/juce_audio_processors_headless/format_types/VST3_SDK')
const out = join(PLUGIN, 'build/tools')
mkdirSync(out, { recursive: true })
const bin = join(out, 'vst3-buses')
execFileSync('clang++', ['-std=c++17', '-w', '-I', sdk, join(PLUGIN, 'scripts/vst3-buses.cpp'), join(sdk, 'pluginterfaces/base/funknown.cpp'),
  '-framework', 'CoreFoundation', '-o', bin], { stdio: 'inherit' })
// The plugin it loads writes its log under ~/Library/Logs: a scratch home takes it, then goes.
const home = mkdtempSync(join(tmpdir(), 'stemista-vst3-buses-'))
let report
try {
  report = execFileSync(bin, [vst3], { encoding: 'utf8', env: { ...process.env, CFFIXED_USER_HOME: home } })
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
