// The build id: the marketing version, the number of commits up to HEAD and HEAD's short hash, with
// -dirty when the checkout has changes git would commit. build-plugin.mjs compiles it into every
// bundle (CFBundleVersion is the number) and the plugin hands it to the UI as PluginState.build.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLUGIN } from './artefacts.mjs'

const ROOT = join(PLUGIN, '..')
const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim()

/** Commits up to `commit`, the first-parent and merged ones alike. */
export const commitCount = (commit) => Number(git('rev-list', '--count', commit))

export function buildId() {
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  // plugin/JUCE and the build trees are ignored, so they never make a build dirty.
  const dirty = git('status', '--porcelain').length > 0
  const commit = git('rev-parse', '--short=7', 'HEAD') + (dirty ? '-dirty' : '')
  const number = commitCount('HEAD')
  return { version, number, commit, label: `${version} (${number}) · ${commit}` }
}
