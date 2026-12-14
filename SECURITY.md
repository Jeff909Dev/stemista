# Security

Stemista runs three local parts:

- **The plug-in** plays audio files that the engine rendered. Its WebView loads its JavaScript and fonts from the installed bundle. It talks to the engine over HTTP on `127.0.0.1:9882`, and it starts the engine when nothing answers there.
- **The engine** is a Python service that listens only on `127.0.0.1:9882`. It refuses any request whose Host header is not `127.0.0.1` or `localhost`, so a web page cannot reach it by rebinding its own domain. The engine:
  - downloads audio from the links you paste, with yt-dlp;
  - downloads the separation and beat models from their publishers on first use;
  - writes songs and stems under `~/Music/Stemista/`, and its environment, settings and models under `~/Library/Application Support/Stemista/`. On Windows these are `%USERPROFILE%\Music\Stemista\` and `%USERPROFILE%\AppData\Local\Stemista\`.
- **The Ableton bridge** is a Live Remote Script that listens only on `127.0.0.1:9881`. It changes your Live set only when you press SEND TO LIVE.

Logs go to `~/Library/Logs/Stemista/`, or `%USERPROFILE%\AppData\Local\Stemista\Logs\` on Windows. A test automation hook reads a local script only when the Standalone is explicitly started with `STEMISTA_STEPS`.

The macOS installer asks for administrator access, so it can install the selected bundles for all users. Its scripts:

- set up the engine's Python environment with a pinned copy of uv, downloading packages from PyPI;
- copy the bridge into the Remote Scripts folder of each Ableton User Library;
- on upgrade, remove earlier copies of the selected bundles and stop a running engine.

The scripts are in [plugin/installer/scripts](plugin/installer/scripts).

The Windows installer asks for administrator access, so it can install the VST3 in `C:\Program Files\Common Files\VST3` and the Standalone app, the engine's code and the bridge in `C:\Program Files\Stemista`. It is not signed with a Windows code-signing certificate; `gh attestation verify` proves that this repository's release workflow built it. It:

- before it copies any file, and before it uninstalls, stops every running engine: a `python.exe` that runs `stemista_engine` from a user's `AppData\Local\Stemista`;
- installs Microsoft's Visual C++ runtime, which it carries, when the PC lacks it or has an older one;
- as the user who started it, not elevated, sets up that user's engine environment with a pinned copy of uv, downloading packages from PyPI (and PyTorch's CUDA build from `download.pytorch.org` on a PC with an NVIDIA graphics card), and copies the bridge into the Remote Scripts folder of each Ableton User Library.

It runs these PowerShell scripts with the execution policy bypassed for their own process only. When a Group Policy turns scripts off, they don't run: then `cmd.exe`, as the same user, writes an `engine.json` that tells the plug-in so. The scripts are in [plugin/installer/win](plugin/installer/win).

Only the latest release gets security fixes. To report a suspected vulnerability, use [Report a vulnerability](https://github.com/Jeff909Dev/stemista/security/advisories/new), which keeps the report private. Include the version and the steps that show the problem. Before you attach logs, remove personal paths and device names.
