# Third-party code

Untouched copies, pinned to a version. To update, copy the same files from the new version and change this table.

| Folder | Source | Version | Licence |
|---|---|---|---|
| `geist/` | https://github.com/vercel/geist-font, from the npm package `geist` 1.7.0 (`dist/fonts`), which Vercel publishes from that repo | `Geist-SemiBold.ttf` and `GeistMono-Medium.ttf` of 1.7.0 | SIL OFL 1.1 (`geist/OFL.txt`) |

Only the two Geist weights the native drag strip paints (`plugin/src/plugin/DragStrip.h`) ship here, embedded as BinaryData. JUCE cannot load woff2.

JUCE itself is cloned into `plugin/JUCE` (ignored) at the commit `plugin/scripts/setup-juce.mjs` pins, under its AGPL option.
