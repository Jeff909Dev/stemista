// Where CMake leaves each bundle. build-plugin.mjs writes them; host-check.mjs and vst3-buses.mjs read them.
import { join } from 'node:path'
import { NAME } from './product.mjs'

export const PLUGIN = new URL('..', import.meta.url).pathname

// The universal build has its own tree, so it never changes the architectures cached in the
// native dev build (CMAKE_OSX_ARCHITECTURES is a FORCE'd cache entry).
export const buildDir = (universal) => join(PLUGIN, universal ? 'build-universal' : 'build')

/** The bundles carry the visible name (shared/product.json); the CMake target keeps the internal id. */
export const bundles = (universal, config = 'Release') => {
  const artefacts = join(buildDir(universal), 'Stemista_artefacts', config)
  return {
    vst3: join(artefacts, `VST3/${NAME}.vst3`),
    au: join(artefacts, `AU/${NAME}.component`),
    app: join(artefacts, `Standalone/${NAME}.app`),
  }
}
