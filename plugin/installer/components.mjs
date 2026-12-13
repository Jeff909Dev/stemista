// The installer choices, in the order Installer shows them. build-installer.mjs packages each one
// as a component package and verify-pkg.mjs checks each one inside the finished .pkg.
// Scripts: plugin/installer/scripts/{preinstall,postinstall}-<id>, plus every *.sh helper.
// kind: "bundle" (a signed plug-in or app bundle), "bridge" (the Remote Script) or "engine".
import { join } from 'node:path'
import { NAME } from '../scripts/product.mjs'
import { PLUGIN, bundles } from '../scripts/artefacts.mjs'

const built = bundles(true)

export const COMPONENTS = [
  {
    id: 'vst3',
    title: 'VST3 plug-in',
    description: 'For Ableton Live and other VST3 hosts.',
    source: built.vst3,
    payload: `${NAME}.vst3`,
    location: '/Library/Audio/Plug-Ins/VST3',
    kind: 'bundle',
  },
  {
    id: 'au',
    title: 'Audio Unit',
    description: 'For Logic Pro and other Audio Unit hosts.',
    source: built.au,
    payload: `${NAME}.component`,
    location: '/Library/Audio/Plug-Ins/Components',
    kind: 'bundle',
  },
  {
    id: 'app',
    title: 'Standalone app',
    description: `${NAME} without a DAW, in /Applications.`,
    source: built.app,
    payload: `${NAME}.app`,
    location: '/Applications',
    kind: 'bundle',
  },
  {
    id: 'bridge',
    title: 'Ableton bridge',
    description:
      'The control surface that lets the engine send stems to Ableton Live. It goes into the Remote Scripts folder of your Ableton User Library. Choose it once in Live: Settings, Link, Tempo and MIDI, Control Surface.',
    source: join(PLUGIN, 'bridge/StemistaBridge'),
    payload: 'StemistaBridge',
    location: '/Library/Application Support/Stemista',
    kind: 'bridge',
  },
  {
    id: 'engine',
    title: 'Engine',
    description:
      'Downloads, separates and analyzes songs, and renders the stems. The installer sets up its Python environment for you: about 460 MB downloaded while it installs, 1.4 GB on disk. Needs Apple silicon, macOS 15 or later and an internet connection.',
    // Staged by engine.mjs: engine/ from git, a universal stemista-render and the pinned uv.
    source: join(PLUGIN, '../engine'),
    payload: 'engine',
    location: '/Library/Application Support/Stemista',
    kind: 'engine',
  },
]

export const pkgFile = (c) => `Stemista-${c.id}.pkg`
export const pkgId = (c) => `com.stepista.stemista.pkg.${c.id}`
