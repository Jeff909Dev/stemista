# Installers

On macOS, Stemista installs from a single `.pkg`: the VST3, the AU, the Standalone, the Ableton bridge and the engine. On a clean Mac with Live 12 nobody runs or copies a script by hand: the installer also sets up the engine's Python environment and writes `engine.json`. The only manual step is choosing StemistaBridge as a Control Surface in Live, and the installer explains it on its last screen. This guide covers how the package is built, what it leaves where, what happens without internet and what public distribution needs. [The Windows installer](#the-windows-installer) is described at the end.

## Building the installer

You need Xcode's Command Line Tools (`pkgbuild`, `productbuild`, `lipo`, `codesign` and `clang++`), Node, Python 3, uv, CMake and internet (the first build downloads uv and the UI's packages).

```sh
npm run installer
```

The command exits with a non-zero code as soon as a step fails. In order, it:

1. Checks that the version in `package.json` matches `project(Stemista VERSION …)` in `plugin/CMakeLists.txt`. To bump the version, change both.
2. Runs `npm run bridge:test` and `npm run installer:test`.
3. Builds the UI and the universal plug-in (arm64 and x86_64, macOS 11 or later) with `build-plugin.mjs --universal --ui`. The universal build goes to `plugin/build-universal/` and leaves the development build in `plugin/build/` alone.
4. Checks that the three bundles carry `ui/dist` and not the placeholder page.
5. Downloads uv 0.10.10 for arm64 and x86_64 from its GitHub release, checks each one's sha256 against the one pinned in `plugin/installer/uv.mjs`, and joins them into one universal binary. It keeps them in `plugin/build-universal/downloads/`, outside git, so the next build downloads nothing.
6. Stages the engine: copies `engine/` without `.venv`, `e2e/out`, caches or the development `stemista-render`, builds a universal `stemista-render` and puts uv in `bin/` with its licences (`plugin/installer/engine.mjs`).
7. Makes one package per component with `pkgbuild` and joins them with `productbuild`.
8. Expands the `.pkg` and checks it with `plugin/installer/verify-pkg.mjs`. If a check fails, it deletes the `.pkg`.

The result is `dist/Stemista-<version>-macOS.pkg`, about 61 MB. The bundles and the engine's binaries are signed ad hoc and the `.pkg` is unsigned; the command says so at the start with an `Unsigned build` line. At the end it prints the step left in Live. With the variables of [Signing and notarizing for distribution](#signing-and-notarizing-for-distribution), the command also signs, notarizes and staples the `.pkg`.

**Agents never run the `.pkg`.** It installs into `/Library`, into the user's `~/Library` and into their Live User Library, so only the user opens it, on their Mac, when they want to install Stemista. The installer's tests run on fake homes (`npm run installer:test`).

To check a `.pkg` that is already built:

```sh
node plugin/installer/verify-pkg.mjs dist/Stemista-0.1.0-macOS.pkg --keep
```

Without installing anything, `verify-pkg.mjs` checks:

- That every binary has both architectures and that `codesign --verify --deep --strict` passes on the three bundles.
- That each bundle carries the built UI in `webapp/index.html` and this checkout's build (below), and that its `preinstall` removes the previous bundle by name.
- That the bridge is in its payload, without `__pycache__`, with the `BRIDGE_VERSION` of `plugin/bridge/StemistaBridge/__init__.py`. That must be the `BRIDGE_VERSION` in `shared/contract.ts`, the oldest the engine works with, or a later patch: "0.1.1" over "0.1.0", never "0.2.0" or "0.0.9".
- That the engine payload carries its code and this checkout's `uv.lock`, without an environment, outputs or caches, and that its `pyproject.toml` asks for `imageio-ffmpeg` and yt-dlp's `deno` extra.
- That `stemista-render` is universal and runs, and that uv is universal, reports the pinned version and carries its licences.
- That every script passes `sh -n` or `bash -n`.

It also runs `installer -pkginfo` and `installer -dominfo`. With `--keep` it leaves the expanded copy in `$TMPDIR`. With `--signed` it adds the checks of a notarized `.pkg`, described in [The command](#the-command).

The `._*` entries that each package's Bom lists are the `com.apple.provenance` attribute that macOS puts on files created on the build Mac, which `xattr -c` cannot remove. Installer restores them as attributes, not files: `pkgutil --expand-full` leaves the engine's 81 files (77 from git, uv, `stemista-render` and two licences) and no `._` file.

### Which build it is

Every build says which one it is: the version, the build number and the short commit, `0.1.0 (37) · 518a6ce`. The plug-in shows it in its header and writes it on the first line of `~/Library/Logs/Stemista/stemista.log`.

- **The number** is the number of commits up to the built commit (`git rev-list --count`). It only grows along `main`, so every new build of `main` is newer for macOS. It is the `CFBundleVersion` of the three bundles and the fourth figure of each package's version in the `.pkg` (`0.1.0.37`), so `pkgutil --pkg-info com.stepista.stemista.pkg.app` says which build is installed.
- **The commit** ends in `-dirty` when the checkout had uncommitted changes at build time. It is in the `StemistaCommit` key of each bundle's `Info.plist` and in the code that hands it to the page.
- **The version** is still the one in `package.json` and `project(Stemista VERSION …)`. It is also the AU's version code, `major << 16 | minor << 8 | patch`, which is why the build number stays out of it.

On the `.pkg`, `verify-pkg.mjs` checks that the three bundles report this checkout's build, that each architecture of the executable carries its commit and that the number is the count of commits up to that commit. So it checks the `.pkg` this checkout has just built: on one from another commit it fails and says which one.

The sources are in `plugin/installer/`:

| File | What it is |
|---|---|
| `build-installer.mjs` | The `npm run installer` command. Writes `distribution.xml` |
| `components.mjs` | The five components: title, description, source and destination |
| `engine.mjs` | Stages the engine payload and builds the universal `stemista-render` |
| `uv.mjs` | The uv version, each build's sha256, the download and the universal binary; also the Windows build |
| `verify-pkg.mjs` | The checks on the finished `.pkg` |
| `macho.mjs` | Finds the Mach-O binaries, to sign and to check them |
| `scripts/` | Each component's `preinstall` and `postinstall` and their `.sh` helpers |
| `resources/` | The welcome, read-me and conclusion texts, in English, with `{name}` for the name in `shared/product.json` |
| `licenses/` | uv's licences (MIT and Apache 2.0), which travel with its binary |
| `tests/test-scripts.sh` | The scripts' tests on fake homes (`npm run installer:test`) |
| `win/` | The Windows installer (below) |

## What it installs and where

The installer shows five options, all selected. It installs for the whole Mac and asks for the administrator password; the engine's environment and the bridge in the User Library go to the user who is logged in.

| Component | Destination | Removed before installing |
|---|---|---|
| VST3 | `/Library/Audio/Plug-Ins/VST3/Stemista.vst3` | The previous version and `~/Library/Audio/Plug-Ins/VST3/Stemista.vst3` |
| AU | `/Library/Audio/Plug-Ins/Components/Stemista.component` | The previous version and `~/Library/Audio/Plug-Ins/Components/Stemista.component` |
| Standalone | `/Applications/Stemista.app` | The previous version and `~/Applications/Stemista.app` |
| Ableton bridge | `/Library/Application Support/Stemista/StemistaBridge/` and a copy in `<User Library>/Remote Scripts/StemistaBridge/` | The previous version in `/Library/Application Support` |
| Engine | `/Library/Application Support/Stemista/engine/`, and its environment in `~/Library/Application Support/Stemista/engine-venv` | The previous engine in `/Library/Application Support`. The environment stays and is updated |

Installer lays the new files over the old ones without removing anything. A leftover file inside a bundle breaks its signature's seal, as happened in Stepista (audit D5-9), and a leftover module in the engine would still load. So each `preinstall` removes what was there. It also removes a developer's copy in their own `~/Library`, so the DAW never lists Stemista twice.

After the AU, its `postinstall` quits `AudioComponentRegistrar` so hosts see the new component without a restart. The three bundles share the identifier `com.stepista.stemista`, and the installer marks them as not relocatable so Installer never writes one over another copy with the same identifier.

### How the engine is set up

The engine's `postinstall` runs `scripts/install-engine.sh <home> <user>` with the console user (`stat -f%Su /dev/console`) and their home from `dscl`. It does everything as that user (`sudo -u`), with a clean environment and only `PATH=/usr/bin:/bin:/usr/sbin:/sbin`:

1. Checks that the Mac can run the engine: torch only publishes wheels for Apple silicon from macOS 14, and essentia for Apple silicon from macOS 15. On an Intel Mac or with macOS older than 15 it downloads nothing and leaves the reason in `engine.json` (below).
2. With the payload's uv, `uv sync --project "/Library/Application Support/Stemista/engine" --frozen --no-dev --python 3.12` creates the environment in `~/Library/Application Support/Stemista/engine-venv`, exactly from the build's `uv.lock`. Python 3.12 is managed by uv and lives in `~/Library/Application Support/Stemista/python`. Downloads are cached in `~/Library/Caches/Stemista/uv`. That is about 420 MB of wheels, and the environment takes 1.4 GB.
3. The engine installs editable: it runs from `/Library/Application Support/Stemista/engine`, where `tool.py` finds `tools/render/build/stemista-render`. The payload belongs to root and the setup writes nothing in it (the e2e below checks it).
4. Checks that the engine imports (`stemista_engine.server`, `imageio_ffmpeg` and `deno`) and runs `python -m stemista_engine.launch install`, which writes `~/Library/Application Support/Stemista/engine.json` as in a checkout: the environment's Python, `-m stemista_engine` and port 9882.
5. Stops an engine still running from that same environment, so the plug-in starts the new one. A development engine (`uv run` in a checkout) is left alone.

A new Mac has no Homebrew, so the engine brings what it used to look for there: ffmpeg through `imageio-ffmpeg` (an ffmpeg 9.0 built with GPL, which the engine runs as a separate program) and deno through yt-dlp's `deno` extra, for YouTube's JavaScript challenges. The engine uses them after the `PATH` and Homebrew, so nothing changes on a development Mac. The separation and beat models are still downloaded by the first job.

The script logs to `/var/log/install.log` and to `~/Library/Logs/Stemista/install.log`, which also collects uv's output:

```sh
grep "Stemista" /var/log/install.log
cat ~/Library/Logs/Stemista/install.log
```

### Without internet, or on a Mac that can't run it

The installation finishes anyway: the engine's `postinstall` always exits 0. When the engine cannot be set up (uv fails within seconds without a network, an Intel Mac, macOS older than 15), `engine.json` is left with a single field, `error`, which says why and what to do. For example:

```json
{"error": "Stemista's engine is not installed: the installer could not download its Python packages (about 420 MB). Connect this Mac to the internet and run the Stemista installer again. Details: ~/Library/Logs/Stemista/install.log"}
```

The plug-in reads it before it tries to start anything (`readConfig` in `plugin/src/engine/EngineClient.cpp`) and returns that text for the `engine` command at once, without waiting. The UI shows ENGINE OFF in the header, with the text in the tooltip. If `engine.json` is missing, or its Python no longer exists, the message asks to run the installer again with the Mac online.

A reinstall without a network over an engine that already worked doesn't break it: if the previous `engine.json` points at a Python that exists, it stays as it was.

### How the bridge reaches Live

The bridge's `postinstall` runs `scripts/install-bridge.sh <home> <user>`, like the engine. If nobody is logged in, it copies nothing and the installation goes on. The script:

1. Reads the User Library of each `~/Library/Preferences/Ableton/Live */Library.cfg`, from the `ProjectPath` and `ProjectName` fields of `UserLibrary/LibraryProject`.
2. Drops duplicates. Skips a User Library whose `ProjectPath` folder does not exist, such as an unplugged drive.
3. With no `Library.cfg` at all, uses `~/Music/Ableton/User Library`.
4. In each User Library, copies the bridge without `__pycache__` to a temporary folder inside `Remote Scripts/` and moves it into place with a rename. A previous copy is removed whole.
5. Gives the user the copy and the folders it creates, with `chown -R <user>:staff`.

Running it twice leaves the same tree. It is the folder Ableton's KB recommends since Live 10.1.13, and it keeps loading after Live updates.

## Turning the bridge on in Live

This step is done once, after installing:

1. Quit Live and open it again.
2. Open **Settings › Link, Tempo & MIDI** (on Windows, **Options › Settings**).
3. In a free **Control Surface** slot, choose **StemistaBridge**.
4. Leave **Input** and **Output** set to **None**.

The installer can't do it for you. Live keeps that choice in `Preferences.cfg`, a binary file with no documented format, and editing it can corrupt the preferences. The bridge works next to other control surfaces, such as Push or AbletonMCP, and next to other bridges on ports 9878 to 9880: Stemista's listens on 9881.

If the plug-in's header says the bridge is missing, look for `StemistaBridge` in the `Log.txt` in `~/Library/Preferences/Ableton/Live <version>/` (on Windows, `%APPDATA%\Ableton\Live <version>\Preferences\`).

## Uninstalling on macOS

Delete these items:

- `/Library/Audio/Plug-Ins/VST3/Stemista.vst3`
- `/Library/Audio/Plug-Ins/Components/Stemista.component`
- `/Applications/Stemista.app`
- `/Library/Application Support/Stemista`
- `~/Library/Application Support/Stemista` (the engine's environment, its settings, `engine.json` and the models)
- `~/Library/Caches/Stemista` and `~/Library/Logs/Stemista`
- `Remote Scripts/StemistaBridge` in your Ableton User Library

Songs and stems stay in `~/Music/Stemista`.

## Tests

```sh
npm run installer:test
```

`plugin/installer/tests/test-scripts.sh` tests the scripts against fake homes and volumes in `$TMPDIR`, without touching the real home, `/Library` or a real User Library (47 checks; 52 with the e2e):

- `install-bridge.sh`: two Lives with different User Libraries, a path with spaces, an unplugged drive, no preferences, an old copy with extra files, the payload's `__pycache__`, and a second run that leaves the same tree.
- `install-engine.sh` with fake uv binaries: the arguments and environment uv gets (and that it gets nothing of Installer's), the `engine.json` left behind, the log, no internet (the `error`, and that an engine that already worked stays), online again, an Intel Mac and macOS 13 and 14 (uv never runs), no payload, and that it stops an engine of its environment without touching another process with the same name.
- `remove-previous.sh`: removes both copies, leaves the neighbours, and doesn't fail when there is nothing.

With `STEMISTA_ENGINE_E2E=1` it adds a run with the real uv on a read-only copy of the engine: it sets up the environment in a fake home (reusing the developer's uv cache, `~/.cache/uv`), checks that the engine finds its own ffmpeg, starts it on a free port and waits for `/health` to answer, and checks that nothing was written in the payload. With a warm cache it takes about 5 seconds.

## Signing and notarizing for distribution

Unsigned, the `.pkg` works on this Mac. On another Mac, Gatekeeper blocks an unsigned `.pkg` downloaded from the internet. The user has to allow it after the first attempt, in **System Settings › Privacy & Security › Open Anyway**. A `.pkg` signed with Developer ID, notarized and with its ticket stapled installs without warnings.

### What you do once

1. Join the Apple Developer Program, at developer.apple.com/programs, with your Apple ID.
2. Open **Xcode › Settings › Accounts** and add your Apple ID.
3. Choose your team and click **Manage Certificates**. With **+**, create a **Developer ID Application** and then a **Developer ID Installer**.
4. Check that they are there and copy their names:

   ```sh
   security find-identity -v | grep "Developer ID"
   ```

5. Create an app-specific password at account.apple.com and keep it in the keychain, for `notarytool`:

   ```sh
   xcrun notarytool store-credentials stemista-notary --apple-id <apple-id> --team-id <TEAMID> --password <app-specific-password>
   ```

6. Add these three lines to `~/.zprofile` and open a new terminal:

   ```sh
   export STEMISTA_SIGN_APP="Developer ID Application: <Name> (<TEAMID>)"
   export STEMISTA_SIGN_INSTALLER="Developer ID Installer: <Name> (<TEAMID>)"
   export STEMISTA_NOTARY_PROFILE=stemista-notary
   ```

### The command

```sh
npm run installer
```

With the three variables, the command does what it does without them, and also:

1. Signs each bundle from the inside out, and uv and `stemista-render` in the engine payload, with `codesign --options runtime --timestamp`. Notarization rejects a `.pkg` with an unsigned binary inside.
2. Signs the `.pkg` with `productbuild --sign … --timestamp`.
3. Checks it with `verify-pkg.mjs`.
4. Uploads it with `xcrun notarytool submit --wait`. If Apple does not accept it, the command stops, leaves the `.pkg` signed but not notarized, and prints the `xcrun notarytool log` command that explains why.
5. Staples the ticket with `xcrun stapler staple`.
6. Checks it with `verify-pkg.mjs --signed`: a Developer ID signature with the hardened runtime and a timestamp on each bundle and each engine binary, the `.pkg` signed by a Developer ID Installer, the ticket stapled, and `spctl --assess` accepting the `.pkg` and each bundle. If a check fails, it deletes the `.pkg`.

With one or two of the three variables set, the command stops before building.

The Python, the wheels, ffmpeg and deno that uv downloads in the `postinstall` are not inside the `.pkg`, so they don't go through notarization. uv downloads them as a command-line process, without the quarantine attribute, and Gatekeeper doesn't block them.

### Why there are no entitlements

With the hardened runtime, an executable needs an entitlement for each exception it uses. Stemista uses none:

- The plug-in has only a stereo output and no input bus, so the Standalone never opens the microphone.
- The WebView is a WKWebView: WebKit runs the JavaScript in its own processes, signed by Apple.
- The VST3 and the AU load inside the DAW's process, which applies its own entitlements.
- uv and `stemista-render` are command-line programs without exceptions: they load no unsigned code into their own process. uv runs the engine's Python as another process.

## The Windows installer

`npm run installer:win`, on Windows only, builds `dist\Stemista-<version>-Windows.exe` with Inno Setup 6 from `plugin/installer/win/Stemista.iss`. It is unsigned, because there is no Windows code-signing certificate, so SmartScreen asks for **More info › Run anyway**; the release attests it with `actions/attest-build-provenance` (`gh attestation verify`). In order, the command:

1. Checks the version in `package.json` against `plugin/CMakeLists.txt` and runs `tests/test-scripts.ps1` (skipped with `--no-tests`).
2. Builds the UI, the plug-in and the engine's render tool. With `--prebuilt` it takes the VST3 and the Standalone in `plugin/build/Stemista_artefacts/Release` and the `stemista-render.exe` in `engine/tools/render/build`, as CI's `plugin` and `engine` jobs leave them. From the VST3 folder it copies only `Stemista.vst3`, without the linker's `.exp` and `.lib`. It checks that both carry `webapp/index.html` and `WebView2Loader.dll`.
3. Downloads uv 0.10.10 for `x86_64-pc-windows-msvc` and checks the sha256 pinned in `plugin/installer/uv.mjs`. Downloads Microsoft's `vc_redist.x64.exe` and checks that its Authenticode signature is valid and Microsoft Corporation's. It keeps both in `plugin/build/downloads`.
4. Stages in `plugin/build/installer-win/stage`: the VST3; the Standalone; the engine (the files git tracks in `engine/`, without `tests`, `e2e` or `eval`, plus the `stemista-render.exe` the engine builds with `python -m stemista_engine.tool build`, clang++ with the static C runtime, which the command checks in its import table, and uv with its licences); the bridge without `__pycache__`; the three scripts; and the texts.
5. Runs ISCC.

| Component | Destination |
|---|---|
| VST3 (always) | `C:\Program Files\Common Files\VST3\Stemista.vst3` |
| Engine (always) | `C:\Program Files\Stemista\engine\`, and its environment in `%USERPROFILE%\AppData\Local\Stemista\engine-venv` |
| Standalone | `C:\Program Files\Stemista\Stemista.exe`, `WebView2Loader.dll` and `webapp\` |
| Bridge | `C:\Program Files\Stemista\StemistaBridge\` and a copy in `<User Library>\Remote Scripts\StemistaBridge\` |

The scripts stay in `C:\Program Files\Stemista\scripts\`, because the uninstaller uses them too. Before it copies anything, `PrepareToInstall` runs `stop-engine.ps1`, which stops, with its process tree, every `python.exe` that runs `stemista_engine` from any user's `AppData\Local\Stemista`: on Windows a running Python keeps its `.pyd` files open. Restart Manager offers to close a DAW that has the VST3 loaded (`CloseApplicationsFilter` includes `*.vst3`; `stop-engine.ps1` frees the environment's `.pyd` files). `[InstallDelete]` removes the previous VST3, engine and bridge, so they never mix with the new ones. When the x64 Visual C++ runtime is missing, or older than the one it carries, the installer installs it: torch and onnxruntime need it, and the plug-in and `stemista-render` link it statically.

### How the engine is set up on Windows

`install-engine.ps1` runs as the user who opened the installer, not elevated, without a window:

1. Sets `engine.json` aside while the environment changes, so an open plug-in can't start the old engine halfway, and stops the engine of that environment.
2. If `nvidia-smi.exe` lists a GPU with driver 527.41 or later and compute capability 5.0 or more, it runs `uv sync --frozen --no-dev --python 3.12 --extra cuda`, and `--extra cpu` when that download or the import check fails. Without a GPU, `--extra cpu` straight away. Python 3.12 is managed by uv in `AppData\Local\Stemista\python` and the cache goes to `AppData\Local\Stemista\Cache\uv`. uv gets only the variables the script sets: it drops `UV_*`, `PYTHON*`, `VIRTUAL_ENV`, `CONDA_*` and `PIP_*`.
3. Checks that `stemista_engine.server`, `imageio_ffmpeg`, `deno` and `torch` import, and runs `python -m stemista_engine.launch install`, which writes `engine.json`.

When the engine cannot be set up, the `engine.json` that worked before comes back, but only if its engine still imports: an upgrade that installed the CUDA build, which then didn't load, and found no network for the CPU build has changed that environment. Otherwise `engine.json` holds an `error` that the plug-in shows. Everything is logged to `%USERPROFILE%\AppData\Local\Stemista\Logs\install.log`, with uv's and Python's output. `install-bridge.ps1` copies the bridge into the User Library of each `%APPDATA%\Ableton\Live *\Preferences\Library.cfg`, or into `Documents\Ableton\User Library` when none names one that exists.

The scripts run in Windows PowerShell with the execution policy bypassed for their own process. A Group Policy that turns scripts off wins over that: then `install-engine.ps1` never runs, and a last step of the installer, which uses `cmd.exe` and not PowerShell, leaves an `engine.json` whose `error` says that the installer could not run its PowerShell script and what to do.

Uninstalling from **Settings › Apps** stops the engine and removes `C:\Program Files\Stemista` and the VST3. The user's data stays: songs, `AppData\Local\Stemista` and the bridge in the User Library.

### Tests on Windows

`npm run installer:win:test` tests the three scripts with fake programs compiled in C# (uv, python, nvidia-smi), under paths with spaces, `é` and `Ł`. The `installer` job of `.github/workflows/windows.yml` runs `tests/install-check.ps1` on a clean runner. It first installs the `.exe` silently with a policy that turns PowerShell scripts off, and checks the `engine.json` error. It then installs again normally, starts the engine from `engine.json` as the plug-in does, and waits for `/health`. It sets the engine up for a second home with non-ASCII letters, and runs `engine/scripts/smoke.py` (FAST separation, beats, key and render of a synthesized song) with the installed Python. It measures what the engine takes, and uninstalls with both engines running.
