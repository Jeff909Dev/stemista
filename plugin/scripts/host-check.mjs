#!/usr/bin/env node
// node plugin/scripts/host-check.mjs: the plugin as a DAW sees it, with no window and without
// Ableton Live.
//
// Builds the plugin (build-plugin.mjs) and StemistaHostCheck, checks the VST3's buses through the
// SDK (vst3-buses.mjs), then loads the VST3 through JUCE's headless VST3 host at 44.1 and 48 kHz,
// in blocks of 512 and 333 (plugin/tools/host-check/HostCheck.cpp). Everything runs in a scratch
// home that goes afterwards (CFFIXED_USER_HOME on macOS, STEMISTA_HOME on Windows): nothing is
// installed and nothing in the user's own home is touched.
//
// auval is not run: it only finds an AU installed in a Components folder.
//
// Prints one table and exits 1 when any check fails.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { cpus, tmpdir } from 'node:os'
import { NAME } from './product.mjs'
import { PLUGIN, WIN, buildDir, bundles, tool } from './artefacts.mjs'
import { buildId } from './build-id.mjs'

const BUILD = buildDir(false)
const BUNDLES = bundles(false)

const run = (cmd, argv) => {
  console.log(`  > ${cmd} ${argv.join(' ')}`)
  execFileSync(cmd, argv, { stdio: 'inherit' })
}
const step = (title) => console.log(`\n=== ${title} ===\n`)

step('Build')
run('node', [join(PLUGIN, 'scripts/build-plugin.mjs')])
run('cmake', ['--build', BUILD, '--config', 'Release', '--target', 'StemistaHostCheck', '-j', String(cpus().length)])

const rows = []
step('VST3 buses through the SDK')
const buses = spawnSync('node', [join(PLUGIN, 'scripts/vst3-buses.mjs'), BUNDLES.vst3], { encoding: 'utf8' })
process.stdout.write(buses.stdout + buses.stderr)
rows.push({ check: 'vst3-buses: instrument, stereo out, no input', config: 'all', ok: buses.status === 0, value: buses.status === 0 ? 'ok' : buses.stderr.trim() })

step('VST3 in a headless host')
const home = mkdtempSync(join(tmpdir(), 'stemista-host-check-'))
try {
  const env = { ...process.env, CFFIXED_USER_HOME: home, ...(WIN ? { STEMISTA_HOME: home } : {}) }
  const host = spawnSync(tool('host-check', 'StemistaHostCheck'), [BUNDLES.vst3], { encoding: 'utf8', env })
  for (const line of host.stdout.split('\n').filter((l) => l.startsWith('{'))) rows.push(JSON.parse(line))
  // Exit 1 means a check failed; anything else (a crash, a bad argument) stopped it half way.
  if (host.status !== 0 && host.status !== 1)
    rows.push({ check: 'StemistaHostCheck ran to the end', config: 'all', ok: false, value: `exit ${host.status ?? host.signal}: ${host.stderr.trim().split('\n').pop()}` })
} finally {
  rmSync(home, { recursive: true, force: true })
}

step('Results')
const checks = [...new Set(rows.map((r) => r.check))]
const configs = [...new Set(rows.filter((r) => r.config !== 'all').map((r) => r.config))]
const table = checks.map((check) => {
  const mine = rows.filter((r) => r.check === check)
  const values = [...new Set(mine.map((r) => r.value))]
  return [mine.every((r) => r.ok) ? 'ok' : 'FAIL', check, values.length === 1 ? values[0] : mine.map((r) => `${r.config}: ${r.value}`).join(' | ')]
})
const widths = [4, Math.max(...table.map((r) => r[1].length))]
console.log(`${NAME} ${buildId().label}, ${configs.join(', ')}\n`)
for (const r of table) console.log(`${r[0].padEnd(widths[0])}  ${r[1].padEnd(widths[1])}  ${r[2]}`)
const failed = rows.filter((r) => !r.ok)
console.log(failed.length ? `\n${failed.length} of ${rows.length} results FAILED\n` : `\nAll ${rows.length} results passed\n`)
process.exit(failed.length ? 1 : 0)
