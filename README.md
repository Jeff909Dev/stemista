# Stemista

Stemista is an instrument for Ableton Live 12: a VST3 and an Audio Unit on macOS, and a VST3 on Windows. Paste YouTube links and it downloads the audio, splits it into stems, and finds every beat, every downbeat and the key. It then plays the stems inside the plug-in, locked to Live's transport, tempo and key. When you want them in your set, it sends them to Live as audio tracks that already sit on the grid.

![Stemista with a song split into four stems, locked to Live at 124 BPM in C minor](docs/images/stemista.png)

## What it does

- **Splits a song into 4 or 6 stems.** Paste one link, several, or a playlist, which adds its first 50 songs. 4 STEMS gives vocals, drums, bass and other. 6 STEMS also separates guitar and piano. BEST uses BS-RoFormer SW; FAST uses HT-Demucs.
- **Locks it to your tempo.** Stemista finds every beat and downbeat with Beat This!, not one average BPM. It renders every stem from the same tempo map onto a straight grid at Live's tempo, so a hand-played song stops drifting and the vocal never slips off the drums. GRID shows how far the beats are from the grid, and opens a check of the worst bar before and after. If the detector is off, ÷2 and ×2 fix half or double time, and the arrows beside BEAT 1 move bar 1 by a beat.
- **Matches your key.** Stemista reads the key from the harmonic stems, without the drums, and tells you how sure it is: HIGH, MEDIUM or LOW, with the runner-up key and each stem's vote. The target key comes from Live 12's Scale, or you pick one. Stems move by the shortest shift, from −6 to +5 semitones. Drums stay untouched unless you turn on PITCH in their lane, and FORMANT in the vocal's lane keeps the voice from sounding chipmunked.
- **Plays in sync inside the plug-in.** Play starts the stems on Live's next bar or beat (LAUNCH: NOW, BEAT or BAR), sample-accurate. FOLLOW LIVE starts and stops them with Live's transport. LOOP repeats a region you draw on the ruler, the mouse wheel zooms, and M and S mute and solo stems.
- **Sends the stems to Live.** SEND TO LIVE creates one track per stem, named and colored like its lane, in the Arrangement or in Session view. It can place them at bar 1, at the playhead, after the last clip, or right after the selected track. You can send the whole song or only the loop, and the tick in each lane says which stems go. FULL MIX adds the original mix, muted, and LOCATORS drops a locator every 16 bars. In Live, each clip's warp is pinned to its exact length in beats, so it stays on the grid if you change the tempo later. You can also drag the stems, or a single stem, straight onto a track, and WAV opens the folder with the files.

![Six stems: vocals, drums, bass, guitar, piano and other](docs/images/six-stems.png)

## Requirements

### macOS

- **The engine needs a Mac with Apple silicon and macOS 15 or later.** The engine is the part that downloads and splits songs. The plug-in itself runs on macOS 11 or later, on Apple silicon and Intel.
- **Ableton Live 12** to send stems to Live. The VST3 and AU also load in other hosts, which can play the stems in sync.
- **An internet connection during installation.** The installer downloads about 420 MB to set up the engine's Python environment, which then takes 1.4 GB on disk. The first song you split downloads the separation and beat models, about 1 GB, once.

### Windows

- **Windows 10 (22H2) or Windows 11, 64-bit.** Stemista installs as a VST3 and a Standalone app. There is no build for Windows on ARM.
- **An NVIDIA graphics card is optional.** With one whose driver is 527.41 or later, the installer sets up the CUDA build of PyTorch and the engine splits songs on the graphics card. Without one, the engine runs on the processor, which takes longer.
- **Ableton Live 12** to send stems to Live. The VST3 also loads in other hosts, which can play the stems in sync.
- **An internet connection during installation.** The installer downloads about 400 MB to set up the engine's Python environment, which then takes 1.3 GB on disk. With an NVIDIA graphics card it downloads about 2.9 GB instead, for the CUDA build of PyTorch. The first song you split downloads the separation and beat models, about 1 GB, once.
- **Microsoft Edge WebView2** draws the plug-in's interface. It is part of Windows 11 and of most Windows 10 PCs.

## Install

### macOS

1. Download `Stemista-<version>-macOS.pkg` from the [latest release](https://github.com/Jeff909Dev/stemista/releases/latest) and open it. It is signed and notarized by Apple, so macOS opens it without a warning.
2. Choose what to install. Everything is selected by default: the VST3, the AU, the Standalone app, the Ableton bridge and the engine. The installer asks for your password, and setting up the engine takes a minute or more.
3. Quit Live and open it again. In **Settings → Link, Tempo & MIDI**, choose **StemistaBridge** in an empty Control Surface slot, and leave its Input and Output set to None. You only do this once. The installer can't do it for you, because Live keeps this choice in a settings file that only Live can safely change.
4. If Live doesn't list Stemista, rescan in **Settings → Plug-ins**. Stemista is an instrument under Plug-ins → Stepista, so put it on a MIDI track.

To check a download, run `pkgutil --check-signature Stemista-<version>-macOS.pkg`. A genuine package reads `signed by a developer certificate issued by Apple for distribution` and `Notarization: trusted by the Apple notary service`. A package changed after signing reads `package is invalid`.

### Windows

1. Close Live. Download `Stemista-<version>-Windows.exe` from the [latest release](https://github.com/Jeff909Dev/stemista/releases/latest) and open it. The installer is not signed with a Windows code-signing certificate, so Microsoft Defender SmartScreen may say "Windows protected your PC". Click **More info**, then **Run anyway**. You can check the file first, as described below.
2. Choose what to install. The VST3 and the engine are always installed; the Standalone app and the Ableton bridge are selected by default. Windows asks for administrator permission. Setting up the engine downloads its Python packages and takes a few minutes.
3. Open Live. In **Options → Settings → Link, Tempo & MIDI**, choose **StemistaBridge** in an empty Control Surface slot, and leave its Input and Output set to None. You only do this once.
4. If Live doesn't list Stemista, turn on **Use VST3 Plug-In System Folders** in **Settings → Plug-ins** and rescan. Stemista is an instrument under Plug-ins → Stepista, so put it on a MIDI track.

To check a download, run `gh attestation verify Stemista-<version>-Windows.exe --repo Jeff909Dev/stemista` with the [GitHub CLI](https://cli.github.com). It proves that this repository's release workflow built the file from the tagged source. In PowerShell, `Get-FileHash Stemista-<version>-Windows.exe` must print the SHA-256 that the release lists.

### Both

The bridge works next to other control surfaces, such as Push. If the plug-in's header says ENGINE OFF, hold the mouse over it to see why. For example, the computer may have been offline during the installation; then connect and run the installer again. Each release lists the SHA-256 checksums of its files in `SHA256SUMS.txt`.

## Where things go

### macOS

- Songs, stems and renders: `~/Music/Stemista/<song>/`. They stay there when you uninstall.
- The engine's environment, settings and models: `~/Library/Application Support/Stemista/`.
- Logs: `~/Library/Logs/Stemista/`.

To uninstall, delete `/Library/Audio/Plug-Ins/VST3/Stemista.vst3`, `/Library/Audio/Plug-Ins/Components/Stemista.component`, `/Applications/Stemista.app`, `/Library/Application Support/Stemista`, `~/Library/Application Support/Stemista`, and `Remote Scripts/StemistaBridge` in your Ableton User Library.

### Windows

- Songs, stems and renders: `%USERPROFILE%\Music\Stemista\<song>\`. They stay there when you uninstall.
- The plug-in: `C:\Program Files\Common Files\VST3\Stemista.vst3`. The Standalone app, the engine's code and the installer's scripts: `C:\Program Files\Stemista`.
- The engine's environment, settings and models: `%USERPROFILE%\AppData\Local\Stemista\`.
- Logs: `%USERPROFILE%\AppData\Local\Stemista\Logs\`, with the installation's in `install.log`.

To uninstall, use **Settings → Apps → Installed apps → Stemista**. It stops the engine and removes the plug-in and `C:\Program Files\Stemista`. To remove everything, also delete `%USERPROFILE%\AppData\Local\Stemista` and `Remote Scripts\StemistaBridge` in your Ableton User Library.

## Use it on music you may use

Stemista downloads audio with [yt-dlp](https://github.com/yt-dlp/yt-dlp). Only download and split recordings you own or have permission to use, and respect the platform's terms and the rights of the artists.

## How it is built

The plug-in is JUCE 8 with a React web UI. It owns playback only. The engine is a local Python service on `127.0.0.1:9882`; it handles downloads, separation, analysis and rendering. StemistaBridge is a Live Remote Script on `127.0.0.1:9881`. `shared/contract.ts` and `shared/engine-api.ts` define how the parts talk to each other. [docs/design.md](docs/design.md) explains the design, and [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build and test it.

## Credits

Stemista stands on these projects. The models download from their own sources on first use, under their own licences.

- [JUCE](https://juce.com) (AGPL-3.0 option)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense)
- [python-audio-separator](https://github.com/nomadkaraoke/python-audio-separator) (MIT), running BS-RoFormer SW and [HT-Demucs](https://github.com/facebookresearch/demucs) (MIT)
- [Beat This!](https://github.com/CPJKU/beat_this) (MIT)
- [Essentia](https://essentia.upf.edu) (AGPL-3.0)
- [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch) (MIT)
- [uv](https://github.com/astral-sh/uv) (MIT or Apache-2.0)
- [Inno Setup](https://jrsoftware.org/isinfo.php) builds the Windows installer, which includes Microsoft's Visual C++ Redistributable under Microsoft's terms
- [Geist](https://github.com/vercel/geist-font) (SIL OFL 1.1)

## License

Stemista is free software under the [GNU Affero General Public License v3.0](LICENSE).
