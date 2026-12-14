// Where CMake leaves each bundle, and how the scripts configure it. build-plugin.mjs writes the
// bundles; run-tests.mjs, host-check.mjs, vst3-buses.mjs and the installers read them.
import { dirname, join } from 'node:path'
import { platform } from 'node:os'
import { fileURLToPath } from 'node:url'
import { NAME } from './product.mjs'

export const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
export const WIN = platform() === 'win32'
export const MAC = platform() === 'darwin'

// The universal build has its own tree, so it never changes the architectures cached in the
// native dev build (CMAKE_OSX_ARCHITECTURES is a FORCE'd cache entry).
export const buildDir = (universal) => join(PLUGIN, universal ? 'build-universal' : 'build')

/** The bundles carry the visible name (shared/product.json); the CMake target keeps the internal id.
    On Windows: the VST3 bundle and the Standalone's exe (no AU). */
export const bundles = (universal, config = 'Release') => {
  const artefacts = join(buildDir(universal), 'Stemista_artefacts', config)
  if (WIN) return { vst3: join(artefacts, `VST3/${NAME}.vst3`), app: join(artefacts, `Standalone/${NAME}.exe`) }
  return {
    vst3: join(artefacts, `VST3/${NAME}.vst3`),
    au: join(artefacts, `AU/${NAME}.component`),
    app: join(artefacts, `Standalone/${NAME}.app`),
  }
}

/** Where the webapp goes in each bundle, as the editor looks for it (PluginEditor.cpp findWebRoot):
    Contents/Resources/webapp, and beside the exe for the Windows Standalone. */
export const webappFolder = (kind, bundle) => (WIN && kind === 'app' ? join(dirname(bundle), 'webapp') : join(bundle, 'Contents/Resources/webapp'))

/** A console tool CMake builds into <build>/<folder>: Visual Studio adds the configuration's folder and .exe. */
export const tool = (folder, name, config = 'Release') =>
  WIN ? join(buildDir(false), folder, config, `${name}.exe`) : join(buildDir(false), folder, name)

/** cmake's configure arguments for a build tree. On Windows: Visual Studio for x64, and the
    Microsoft.Web.WebView2 NuGet package from --webview2 <dir> or STEMISTA_WEBVIEW2_DIR (else JUCE's
    FindWebView2 looks in the user's NuGet folder). */
export function configureArgs({ universal = false, config = 'Release', id, webview2 }) {
  const out = ['-S', PLUGIN, '-B', buildDir(universal)]
  if (WIN) {
    out.push('-A', 'x64')
    const location = webview2 ?? process.env.STEMISTA_WEBVIEW2_DIR
    if (location) out.push(`-DJUCE_WEBVIEW2_PACKAGE_LOCATION=${location}`)
  } else {
    out.push(`-DCMAKE_BUILD_TYPE=${config}`)
    if (MAC) out.push(`-DSTEMISTA_UNIVERSAL=${universal ? 'ON' : 'OFF'}`)
  }
  out.push(`-DSTEMISTA_BUILD_NUMBER=${id.number}`, `-DSTEMISTA_COMMIT=${id.commit}`)
  return out
}
