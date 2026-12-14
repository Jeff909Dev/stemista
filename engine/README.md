# stemista-engine

Stemista's local engine (docs/design.md): Python 3.12 + uv + FastAPI on 127.0.0.1:9882. It owns the jobs (download,
separation, analysis), the songs, the renders and the client of the Live bridge. Its HTTP API and types are
`shared/engine-api.ts`; `src/stemista_engine/models.py` mirrors them by hand.

## Commands

From the repo root:

| What | Command |
|---|---|
| Install the venv, build the render tool, write engine.json | `uv sync --directory engine && uv run --directory engine python -m stemista_engine.tool build && uv run --directory engine python -m stemista_engine.launch install` |
| Build the render tool only | `uv run --directory engine python -m stemista_engine.tool build` |
| Tests (fake provider, temp home, fake bridge) | `uv run --directory engine pytest` |
| Tests that need the real models too | `uv run --directory engine pytest -m models` (models from a previous e2e run in `engine/e2e/out/models`, or `STEMISTA_TEST_MODELS`) |
| Run the engine | `uv run --directory engine python -m stemista_engine` |
| Run it on the fake provider (UI and plugin e2e) | `STEMISTA_PROVIDER=fake uv run --directory engine python -m stemista_engine` |
| Real end-to-end run | `uv run --directory engine python e2e/run.py <youtube-url>` |
| Rewrite `shared/golden/engine/*.json` | `uv run --directory engine python scripts/make_examples.py` |
| Rewrite `tests/data/key-essentia.json` (Essentia's answers, checked against the numpy chain everywhere) | `uv run --directory engine python tests/test_key.py` (on a Mac or Linux, where Essentia installs) |

On Windows add an extra to every `uv sync` and `uv run`: `--extra cpu` (torch from PyPI), or `--extra cuda` on a PC
with an NVIDIA GPU (torch 2.14 built for CUDA 12.6). The render tool builds with clang++: Visual Studio's own (its
"C++ Clang tools for Windows" component, found with vswhere) or LLVM's on PATH; it links the C runtime statically.


## Environment

| Variable | Effect |
|---|---|
| `STEMISTA_PORT` | The port to listen on (default 9882; the plugin sets it from engine.json). A second engine finds it taken and exits with code 3. |
| `STEMISTA_HOME` | Stands in for the home folder when it is absolute (a leading `~` is the real home; anything else is ignored, as the plugin does): Application Support (AppData\Local on Windows), Logs and `~` in STEMS FOLDER all go under it. Tests and e2e runs use it; nothing touches the real `~/Library`, `AppData` or `~/Music`. |
| `STEMISTA_MODELS` | Where separation and beat models live (default `models/` in the engine's folder, below). |
| `STEMISTA_PROVIDER=fake` | No network, no models: a "download" synthesizes a 40-bar house groove at 123.6 BPM drifting +-0.4 BPM in a key taken from the video id (`k09m...` is A minor: `k`, two-digit root, `m`/`M`); ids starting `private`, `agelimit`, `gone` fail like those videos; a playlist expands to three videos. Grid, key, render and send run for real. |
| `STEMISTA_FAKE_BARS`, `STEMISTA_FAKE_DELAY` | The fake song's length (40) and the seconds each fake step takes (0.5). |
| `STEMISTA_BRIDGE_PORT` | The bridge's port (default 9881). With the fake provider the engine talks to a bridge only when this is set, so a fake run never reaches a Live that is open on the Mac. |
| `STEMISTA_RENDER_TOOL` | Another `stemista-render` binary. |

## Files

- The engine's folder, `~/Library/Application Support/Stemista/` on the Mac and `~\AppData\Local\Stemista\` on
  Windows (from the home folder, not from `%LOCALAPPDATA%`); logs in `~/Library/Logs/Stemista/` and
  `~\AppData\Local\Stemista\Logs\`. It holds `settings.json`, `jobs.json`, `songs.json` (song id -> folder),
  `engine.json` (written by `launch install`), `models/` (audio-separator's files in `separator/`, Beat This!'s
  `beat_this-final0.ckpt`), `work/<jobId>/` while a job runs.
- `<STEMS FOLDER>/<Title>/` (default `~/Music/Stemista`): `source.wav` (48 kHz stereo float), `stems/<stem>.wav`
  (same length, sample-aligned), `song.json`, `analysis.json` (the tracker's raw beats and downbeats, the drum
  onsets, the grid fixes, the key and the Analysis), `renders/<renderId>/<stem>.wav` (and `render.json`, its
  Render), `clips/<renderId>-<startBeat>-<endBeat>/<stem>.wav` (SEND = LOOP's cuts, never deleted: Live plays a
  dropped file where it lies), `peaks/`. A title becomes a folder name both systems accept: no `/\:<>"|?*`, no dot
  or space at either end, `_` before a Windows device name (`CON`, `NUL`, `COM1`...), at most 80 characters.

## How it works

- **Jobs** (`jobs.py`, `pipeline.py`): one worker, FIFO. A job running when the engine stopped is queued again at the
  front once; interrupted twice, it fails.
- **Separation and beats** run in a child process (`worker.py`), so torch never loads in the server and a cancel
  kills it at once. It runs on CUDA when torch sees an NVIDIA GPU, else on MPS, else on the CPU; a step that fails
  on CUDA runs again on the CPU. fast: `htdemucs` / `htdemucs_6s`; best: `model_bs_roformer_ep_368_sdr_12.9628.ckpt` (12.1 dB
  vocals SDR in audio-separator's own benchmark, its best BS-RoFormer; fp16 on MPS, 2.2x faster, the same vocals to
  54 dB) for VOCALS, then `htdemucs_ft` /
  `htdemucs_6s` on the instrumental; what Demucs still calls voice in the instrumental goes to OTHER, so the stems
  keep summing to the source. audio-separator's peak normalisation is kept out of the way (the mix
  goes in 6 dB down). The models run at 44.1 kHz; the stems come back to 48 kHz and the pipeline measures
  their sum against the source (cross-correlation) and fixes any offset, so every stem is sample-aligned.
- **Grid** (`grid.py`): Beat This! peaks refined to a fraction of a 20 ms frame, cleaned (doubled beats dropped,
  missed ones filled), the beats of quiet edges dropped, stray beats put back on their local tempo line, all beats
  moved by the tracker's median lag behind the drum hits, then each onto its drum hit within 15 ms (`onsets.py`;
  loudness-gated, so a shaker is not a beat). BPM is a least-squares fit over every beat. The raw tracker output is
  never changed, so halve, double and the downbeat moves undo.
- **Key** (`key.py`): Essentia's KeyExtractor chain with the edmm profile, step by step, on the harmonic stems
  summed; the stems' own votes are shown. On Windows, where Essentia has no wheel, the same chain ported to numpy
  from Essentia's source: `tests/test_key.py` holds every frame's HPCP within 1e-4 and the key and strength equal. edmm only answers minor; the alternative is the runner-up over 24 keys,
  majors scored with edma's major profile. Confidence: strength 0.85 / 0.75, "high" only when the key holds over
  80 % of the song's 30 s segments, one level down when it holds over less than half or the full mix reads another
  key. Every variant was measured against rekordbox's keys on 154 tracks of a DJ library.
- **Stems sum to the source exactly** (`pipeline.fit_stems`): the separator's residual is shared out, its
  vocal-dominated time-frequency bins to VOCALS and the rest to OTHER.
- **Render** (`render.py`, `tools/render/render.cpp`): one time map per song, one `stemista-render` process per
  stem (`stemista-render.exe` on Windows, which takes its paths as UTF-16). See the file headers for the latency and rounding rules.
- **SEND = LOOP** (`clips.py`): a range of song beats cut out of a render's files in whole samples, no fades, for
  DRAG (`POST /songs/{id}/clips`) and for a send with `range`; a warp cut keeps the markers inside it. About 8 ms
  for 16 bars of 4 stems through the API, 1 ms once cached.
