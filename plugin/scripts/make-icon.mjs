#!/usr/bin/env node
// Renders plugin/resources/icon/icon.svg to icon-1024.png with headless Chromium (Playwright), the
// Standalone's icon (ICON_BIG in plugin/CMakeLists.txt, which JUCE turns into the .icns).
//
//   node plugin/scripts/make-icon.mjs [--playwright-from <dir with node_modules/playwright>]
//
// Playwright comes from ui/ by default; --playwright-from takes it from another checkout's folder.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const at = process.argv.indexOf('--playwright-from')
const from = at > 0 ? path.resolve(process.argv[at + 1]) : path.join(root, 'ui')
const { chromium } = createRequire(path.join(from, 'package.json'))('playwright')
const dir = path.join(root, 'plugin/resources/icon')
const svg = readFileSync(path.join(dir, 'icon.svg'), 'utf8')

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 })
await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg}</body></html>`)
await page.locator('svg').screenshot({ path: path.join(dir, 'icon-1024.png'), omitBackground: true })
await browser.close()
console.log('wrote plugin/resources/icon/icon-1024.png')
