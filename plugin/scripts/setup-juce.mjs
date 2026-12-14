#!/usr/bin/env node
// Clones JUCE into plugin/JUCE at the commit the family pins. Prefers a local clone of a sibling
// checkout (no network) and falls back to GitHub. Safe to rerun. plugin/JUCE is always a clone of
// its own, never a link to another checkout's.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const JUCE_COMMIT = '501c07674e1ad693085a7e7c398f205c2677f5da'
const PLUGIN_DIR = fileURLToPath(new URL('..', import.meta.url))
const JUCE_DIR = join(PLUGIN_DIR, 'JUCE')
// Another checkout next to this one that pins the same JUCE (any <sibling>/plugin/JUCE) saves the
// download.
const SIBLINGS = join(PLUGIN_DIR, '../..')
const LOCAL_CLONES = readdirSync(SIBLINGS)
  .map((d) => join(SIBLINGS, d, 'plugin/JUCE'))
  .filter((c) => c !== JUCE_DIR && !c.startsWith(join(PLUGIN_DIR, '..')))
const REMOTE = 'https://github.com/juce-framework/JUCE.git'

const git = (args) => execFileSync('git', ['-C', JUCE_DIR, ...args], { stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim()
const hasCommit = () => {
  try {
    git(['cat-file', '-e', `${JUCE_COMMIT}^{commit}`])
    return true
  } catch {
    return false
  }
}

if (existsSync(JUCE_DIR) && lstatSync(JUCE_DIR).isSymbolicLink())
  console.log('plugin/JUCE is a link to another checkout: using it as it is (never remove through it)')
else if (!existsSync(join(JUCE_DIR, '.git'))) {
  const source = LOCAL_CLONES.find((c) => existsSync(join(c, '.git'))) ?? REMOTE
  console.log(`Cloning JUCE from ${source}`)
  execFileSync('git', ['clone', '--quiet', '--no-checkout', source, JUCE_DIR], { stdio: 'inherit' })
}

if (!hasCommit()) {
  console.log(`Fetching ${JUCE_COMMIT} from ${REMOTE}`)
  git(['fetch', '--quiet', REMOTE, JUCE_COMMIT])
}

git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', JUCE_COMMIT])
const head = git(['rev-parse', 'HEAD'])
if (head !== JUCE_COMMIT) {
  console.error(`JUCE is at ${head}, expected ${JUCE_COMMIT}`)
  process.exit(1)
}
console.log(`JUCE ready at ${head}`)
