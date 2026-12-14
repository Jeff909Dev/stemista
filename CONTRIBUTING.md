# Building Stemista

## On macOS

You need:

- a Mac with Apple silicon and macOS 15 or later;
- Git, Xcode and its command line tools;
- CMake 3.22 or later;
- Node.js 26 with npm;
- [uv](https://github.com/astral-sh/uv).

The setup script fetches the pinned JUCE revision from its upstream repository.

```sh
npm --prefix ui ci
npm run ui:check          # type-check, lint and the UI tests
npm run engine:test       # the engine, with its fake provider and a fake bridge
npm run bridge:test       # the Live Remote Script, against a fake Live
npm run plugin:test       # the C++ tests
npm run installer         # dist/Stemista-<version>-macOS.pkg, universal, unsigned, with its checks
```

`npm run installer` never installs anything on your Mac. To install, open the `.pkg` it builds. With `STEMISTA_SIGN_APP`, `STEMISTA_SIGN_INSTALLER` and `STEMISTA_NOTARY_PROFILE` set to your Developer ID identities and a notarytool keychain profile, it also signs, notarizes and staples the package. [docs/installer.md](docs/installer.md) covers what goes where.

## On Windows

You need Windows 10 (22H2) or Windows 11, 64-bit, with:

- Git, Node.js 26 with npm, [uv](https://github.com/astral-sh/uv) and CMake 3.22 or later;
- Visual Studio 2022 or later with the Desktop development with C++ workload and its C++ Clang tools: the engine builds its render tool with that `clang++` (`engine/src/stemista_engine/tool.py`), and the installer ships that build;
- the WebView2 SDK, which JUCE finds in your NuGet folder: `Install-Package Microsoft.Web.WebView2 -Scope CurrentUser -RequiredVersion 1.0.3485.44 -Source https://www.nuget.org/api/v2` in PowerShell;
- [Inno Setup 6](https://jrsoftware.org/isinfo.php), for the installer.

```powershell
npm --prefix ui ci
npm run plugin:setup
npm run plugin:test                                 # the C++ tests
npm run plugin:full                                 # the VST3 and the Standalone, with the UI
uv run --directory engine --extra cpu pytest        # the engine; --extra cuda with an NVIDIA graphics card
npm run installer:win:test                          # the installer's PowerShell scripts, against fakes
npm run installer:win                               # dist\Stemista-<version>-Windows.exe, unsigned
```

`npm run installer:win` never installs anything. It packages the VST3, the Standalone, the engine (with a `stemista-render.exe` it compiles and the pinned uv) and the bridge with [plugin/installer/win/Stemista.iss](plugin/installer/win/Stemista.iss). [.github/workflows/windows.yml](.github/workflows/windows.yml) builds and tests all of this on a clean Windows runner: it installs the result silently, starts the engine from what it installed, runs the real separation, beat, key and render chain on a synthesized song with `engine/scripts/smoke.py`, and uninstalls it.

## Both

To work on the UI, run `npm run ui:dev` and open the local address in a browser. The mock engine in `ui/src/bridge/mock/` answers every command and every engine route. `npm run ui:shots` takes screenshots of each scene in headless Chromium, after `npm --prefix ui exec -- playwright install chromium`.

`shared/contract.ts` (UI and plug-in) and `shared/engine-api.ts` (UI, engine and bridge) are the contracts between the parts. The C++ in `plugin/src/bridge/Contract.{h,cpp}` and the Python in `engine/src/stemista_engine/models.py` mirror them by hand. A rule that two sides implement has shared cases in `shared/golden/`: change both sides in the same commit.

Never put third-party audio in the repository: tests synthesize their signals in code. When you report an audio or sync problem, or send a change, include your Live version, the sample rate, the buffer size and the tests you ran.
