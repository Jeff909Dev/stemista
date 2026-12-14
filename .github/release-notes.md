## Install

### macOS

1. Download `{name}-<version>-macOS.pkg` below and open it. It is signed and notarized by Apple, so macOS opens it without a warning. Keep the Mac online: the installer sets up the engine (about 420 MB).
2. Choose what to install (everything by default): the VST3, the AU, the Standalone app, the Ableton bridge and the engine. It asks for your password.
3. Quit Live and open it again. In **Settings → Link, Tempo & MIDI**, choose **StemistaBridge** in an empty Control Surface slot, with Input and Output set to None. Only once.
4. If Live doesn't list it, rescan in **Settings → Plug-ins**. {name} is an instrument under Plug-ins → Stepista: put it on a MIDI track.

The engine, which downloads and splits the songs, needs Apple silicon and macOS 15 or later. Check the download with `pkgutil --check-signature {name}-<version>-macOS.pkg`.

### Windows

1. Close Live. Download `{name}-<version>-Windows.exe` below and open it. It is not signed with a Windows code-signing certificate: if SmartScreen says "Windows protected your PC", click **More info**, then **Run anyway**. Keep the PC online: the installer sets up the engine (about 400 MB, or about 2.9 GB with an NVIDIA graphics card).
2. Choose what to install (everything by default): the VST3, the Standalone app, the Ableton bridge and the engine. Windows asks for administrator permission.
3. Open Live. In **Options → Settings → Link, Tempo & MIDI**, choose **StemistaBridge** in an empty Control Surface slot, with Input and Output set to None. Only once.
4. If Live doesn't list it, turn on **Use VST3 Plug-In System Folders** in **Settings → Plug-ins** and rescan. {name} is an instrument under Plug-ins → Stepista: put it on a MIDI track.

It needs Windows 10 (22H2) or Windows 11, 64-bit. With an NVIDIA graphics card the engine splits songs on it; without one, on the processor. Check the download with `gh attestation verify {name}-<version>-Windows.exe --repo Jeff909Dev/stemista`.

### Both

The first song you split downloads the separation and beat models (about 1 GB), once. Each file's SHA-256 is in `SHA256SUMS.txt`. The source of every version is in this repository under the GNU AGPL v3.
