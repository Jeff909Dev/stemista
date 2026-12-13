## Install

1. Download `{name}-<version>-macOS.pkg` below and open it. It is signed and notarized by Apple, so macOS opens it without a warning. Keep the Mac online: the installer sets up the engine (about 460 MB).
2. Choose what to install (everything by default): the VST3, the AU, the Standalone app, the Ableton bridge and the engine. It asks for your password.
3. Quit Live and open it again. In **Settings → Link, Tempo & MIDI**, choose **StemistaBridge** in an empty Control Surface slot, with Input and Output set to None. Only once.
4. If Live doesn't list it, rescan in **Settings → Plug-ins**. {name} is an instrument under Plug-ins → Stepista: put it on a MIDI track.

The engine, which downloads and splits the songs, needs Apple silicon and macOS 15 or later. The first song you split downloads the separation and beat models (about 1 GB), once.

Check the download with `pkgutil --check-signature {name}-<version>-macOS.pkg` or against `SHA256SUMS.txt`. The source of every version is in this repository under the GNU AGPL v3.
