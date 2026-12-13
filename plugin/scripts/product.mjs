// The product's visible name (shared/product.json, the only place it lives), for the plugin's Node
// scripts. CMake reads the same file (plugin/CMakeLists.txt).
import { readFileSync } from 'node:fs'

export const PRODUCT = JSON.parse(readFileSync(new URL('../../shared/product.json', import.meta.url), 'utf8'))

// The name ends up in bundle names and a plist, so it stays plain.
if (!/^[A-Za-z0-9][A-Za-z0-9 .-]*$/.test(PRODUCT.name))
  throw new Error(`shared/product.json: "${PRODUCT.name}" may only use letters, digits, spaces, dots and hyphens`)

/** What the product is called: its bundles and its window. */
export const NAME = PRODUCT.name
