# Stemista: design

Stemista is a VST3 and AU instrument (plus a Standalone used for checks) for Ableton Live 12. It
takes one or many YouTube links. For each, it downloads the audio, separates it into stems, finds
every beat, downbeat and the key, and then does two things with those stems:

1. **Plays them inside the plugin**, locked to Live's transport, at Live's tempo and in Live's key.
2. **Sends them to Live** as audio tracks (Arrangement or Session), already on Live's grid, so a
   vocal never drifts from the beat.

The UI follows an approved mock-up control by control.

## Why it exists, and what makes it fail

Stemista is for house and tech house producers who want to pull a vocal, a bass line or a drum
break from a track on YouTube and have it in their set, playing on their grid and in their key,
without warping by hand.

The product fails, even if every part works, when:

- a stem lands off the grid anywhere in the song (the drift of a hand-played track is not corrected,
  the first downbeat is wrong, or the stems drift from each other);
- the key is wrong and nothing says it is not sure;
- in-plugin playback is not sample-locked to Live (it flams against Live's kick);
- it steals focus, shows windows, or touches the user's Live set during tests.

## Parts

| Part | What it is | Where |
|---|---|---|
| Plugin | JUCE 8 instrument, WebView UI, StemPlayer, drag strip. Thin: owns playback only | `plugin/` |
| UI | React 19 + Vite + TypeScript + Tailwind v4, mock engine for the browser | `ui/` |
| Engine | `stemista-engine`, Python 3.12 + uv + FastAPI on 127.0.0.1:9882: jobs, download, separation, analysis, render, the Live bridge client | `engine/` |
| Render tool | `stemista-render`, a C++ CLI against signalsmith-stretch: tempo map + transpose + formant, one stem per call | `engine/tools/render/` |
| Bridge | `StemistaBridge`, a Live Remote Script on 127.0.0.1:9881, one JSON object per line | `plugin/bridge/StemistaBridge/` |
| Contract | `shared/contract.ts` (UI <-> plugin), `shared/engine-api.ts` (UI <-> engine), goldens | `shared/` |

The stack is the family's (JUCE pinned at `501c07674e1ad693085a7e7c398f205c2677f5da`, the same
build, test, screenshot and installer tooling as Effectista).

Ports: the family's other Live bridges and engines use 9878 to 9880. Stemista takes
**9881** (bridge) and **9882** (engine).

## Data flow

```
YouTube links ─▶ engine job: download (yt-dlp) ─▶ separate ─▶ analyze (beats, downbeats, key)
                                                           │
                         ~/Music/Stemista/<Title>/  ◀──────┘  source.wav, stems/*.wav, analysis.json
                                                           │
UI asks engine: render(bpm = Live's, shift = key move) ────┤  renders/<renderId>/*.wav (cached)
                                                           │
       ┌─── plugin StemPlayer loads the render, plays it locked to the host ppq
       └─── engine send: bridge creates tracks + clips at beats, warp pinned
```

The UI talks to the engine only through the plugin's `engine` command, and to Live
only through the engine (`GET /live`, `POST /songs/{id}/send`).

## Analysis

- **Download**: `yt-dlp` (Unlicense) to the best audio, decoded with ffmpeg to 48 kHz stereo float
  WAV (`source.wav`). Accepts watch, youtu.be, shorts and music.youtube links; a playlist link
  expands to its first 50 videos, and the window says how many stayed out. Title from the video's metadata.
- **Separation** (`python-audio-separator`, MIT, on MPS):
  - `quality: "fast"`: `htdemucs` (4 stems) or `htdemucs_6s` (6 stems).
  - `quality: "best"`: jarredou's BS-RoFormer SW, 6 stems in one pass (for 4 stems, GUITAR and PIANO
    go into OTHER). MVSEP Multisong SDR: vocals 11.30, drums 14.11, bass 14.62, other 8.72, against
    10.87 for the BS-RoFormer viperx vocals model it replaced (plus htdemucs_ft for the rest) and 10.58
    for Gabox's Mel-RoFormer FV4 (fuller vocals, more bleed). On an M5 Max a 238 s song takes 40–69 s,
    against 178 s before, and its stems sum to the source within −35.9 dB before the residual is shared.
  - Stems are written sample aligned with `source.wav` (same length, no offset) and, when that adds
    no audible vocal bleed, summing to it exactly: what the separator leaves out (35 dB under the mix
    with `fast`, 24 dB with `best`) is shared out, its time-frequency bins where the vocals outweigh
    the rest to VOCALS and the others to OTHER. Added to OTHER whole it would raise OTHER's vocal bleed
    by up to 2.1 dB (`fast`) and 8.2 dB (`best`); split, by a median 0.28 dB (`fast`, 12 tracks) and
    0.72 dB (`best`, 3 tracks). A song whose split would still raise it by more than 1 dB keeps the separator's
    stems as they came (measured 2026-12-12).
- **Beats and downbeats**: Beat This! (`beat_this`, MIT, code and weights) on the
  full mix. Output: beat times and downbeat times in seconds.
- **Grid**: from the beats, `beatsPerBar` = 4 (v1 is 4/4 only), `firstDownbeatSec`, the average BPM
  (a least-squares fit over the beats the drums hold, when there are 32 of them; else over all beats),
  the tempo curve per bar, `driftBpm` (largest bar tempo off the average, over the bars the drums hold)
  and `gridConfidence` (share of the tracker's downbeats, where the drums hold the grid, that fall on
  every 4th beat). Manual fixes: halve, double, and move the downbeat by one beat
  (`PATCH /songs/{id}/grid`).
  A beat on a drum hit is an exact anchor; so is one on the straight line between two anchors at most
  16 beats apart. Every other run of beats (a drumless intro, a fade-out) goes onto a smooth tempo
  curve: a smoothing spline of beat time over beat index through the run and the anchors around it,
  as tight as the tracker's own jitter there allows, smoothed more until the stretch ratio changes by
  at most 2 % from one beat to the next. Beat This! jitters 5-7 % from beat to beat in a drumless
  intro; pinned beat by beat, that reached the render as a ratio swinging up to 30 % every half
  second, a warble on a held vocal (measured 2026-12-13). `freeBars` names those runs
  ([from, to] bars where fewer than half the beats are anchored), so the UI can say "free tempo,
  bars 1-21" over the tempo curve instead of a drift.
- **Key**: Essentia's `KeyExtractor` with the `edmm` profile (chosen on a 2,589-track DJ library), run on
  the **harmonic stems summed** (everything but DRUMS), plus one vote per harmonic stem, shown in KEY. edmm's major
  profile is flat, so it always answers minor: a major song comes back as its relative minor (the shift rule treats
  both alike). The alternative is the runner-up over the 24 keys, the majors scored with edma's major profile, so a
  major song's own key is often the alternative (25 of 43 major tracks in the test set). The user can override the key
  (`PATCH /songs/{id}/key`).
  Confidence (`key.confidence`, measured 2026-12-12): `strength` 0.85 and up is `high`, 0.75 and up
  `medium`, else `low`; `high` also needs the key to hold over 80 % of the song's 30 s segments; a key that holds
  over less than half the song, or that the full mix reads differently, comes down one level each. Measured against
  rekordbox on 154 tracks of a DJ library (exact, exact or relative): `high` 41 % of the songs, 84 % / 86 % (92 % within one
  Camelot step); `medium` 25 %, 77 % / 80 %; `low` 34 %, 38 % / 42 %; all 67 % / 70 %. edmm on the full mix gets
  65 % / 68 % on the same tracks; no variant tried (stem votes, a major/minor decision, segment voting, the bass's
  root, tuning correction, a profile fitted to rekordbox) beat either by more than chance.
- **Jobs**: one worker. A job that was running when the engine stopped is queued again, at the front, once; a job
  interrupted twice comes back failed.

## Tempo lock (the main promise)

All stems of a song share **one** time map, built from its beats, so they never drift from each
other.

- Source beat `k` is at `t_k` seconds (from Beat This!, `k = 0` at the first downbeat; beats before
  it are extrapolated backwards at the first interval to cover the pickup).
- The render places beat `k` at exactly `k × 60 / bpm` seconds after the render's bar-1 line, at the
  target `bpm`. The render starts `preBars` whole bars before the first downbeat (enough to hold the
  pickup, silence-padded), so **sample 0 of every render file is on a bar line**, beat
  `-preBars × 4` of the song.
- `stemista-render` feeds Signalsmith Stretch segment by segment: input `[t_k, t_{k+1})`, output
  length `round(o_{k+1}) − round(o_k)` samples, so rounding never accumulates. It primes and flushes
  the stretcher so its latency never shifts the output (`outputSeek`/flush, measured by a test).
- After the last beat, the tail keeps the last interval's ratio.
- `method: "print"` (default): the files above. The bridge puts them in Live warped, with the file's
  end pinned to its exact length in beats, so a later tempo change in
  Live keeps them on the grid.
- `method: "warp"`: the original stems (no stretch, transposed only if the key moves) and one warp
  marker per beat, `{beat_time: k - preBeats, sample_time: t_k}`; Live stretches.
- `tempo: "song"`: the render's `bpm` is the song's average BPM rounded to 0.01, and the send sets
  Live's tempo to it first. The stems still straighten (the drift is removed). Until that send the
  player follows Live's clock, so what it plays is rendered at Live's tempo (a render at the song's
  would only be bent back to it by varispeed, key and all); the window says so. In the Standalone
  nothing else sets a tempo and the song's own is played.

**Falsifiable target** (`engine` tests on synthetic audio): a click track whose tempo drifts ±0.5
BPM around 123.6 renders at 124.00 with every click within **1 ms** of its grid line, on every stem,
and two stems rendered from the same source stay sample-identical in timing. The grid check (GRID ± ms under LOCKED) shows the
worst bar of the real song: the source beats against a constant grid ("UNLOCKED") and the onsets
measured in the render against its grid ("LOCKED"). A beat's drum hit is read in the source drums
(the nearest hit as loud as a beat's within 25 ms, not a shaker), and where the render put it is
measured by cross-correlating the energy envelope of the attacks (above 1 kHz) of the source and the
render: a phase vocoder keeps attacks in place better than a kick's low body.
- The grid follows the drums, not the tracker: Beat This! answers some 10-20 ms after a kick's
  attack (17.9 ms on the first real song), so every beat moves by the tracker's median lag behind the
  drum hits, then onto the hit within 15 ms; stray beats go back onto their local tempo line first,
  and the beats of a quiet fade-in or fade-out are dropped (the grid extrapolates there). LOCKED reads green up to 2 ms, neutral to 5 ms and red only above 5 ms, an audible flam: Signalsmith softens real attacks by about ±1 ms (p95).

## Key lock

- Target key: Live 12's Scale (`song.root_note`, `song.scale_name`, read by the bridge) when the
  bridge answers; otherwise the key picked in PICK. SONG keeps the song's key.
- Shift rule (`shared/golden/key-shift.json`): same mode → target root;
  source major to target minor → the target's relative major; source minor to target major → its
  relative minor. The move is the shortest, in `[-6, +5]` semitones. SHIFT −/+ overrides it in
  `[-6, +6]`.
- DRUMS never transpose unless PITCH is on in their lane (which reads 0). VOCALS keep their formants
  while FORMANT is on in theirs (Signalsmith's formant compensation).
- Camelot codes from `shared/golden/camelot.json`.

## In-plugin playback (StemPlayer)

The plugin is an instrument with one stereo output and no audio input. It holds one render (all
stems of a song at the host's tempo, already transposed) and plays it locked to the host
(`plugin/src/audio/StemPlayer.{h,cpp}`):

- **Load**: `stems.load` with the render's files, its `bpm` and `firstBeat` (the song beat at file
  sample 0). The files are read and resampled to the host rate off the audio thread (a
  Kaiser-windowed sinc, passband flat to 0.905 of the lower Nyquist, stopband 110 dB down: a 1 kHz
  tone comes out 132 dB clean and 23 kHz folds back 116 dB down at 48 to 44.1 kHz; a 6-minute stem
  takes 0.4 s), then handed over lock-free (`Handoff`). A render read at one rate is read again
  when the host's rate changes; it plays meanwhile at the right speed. The Live set saves the render
  the player holds, its mix, loop and launch, and the plugin reads it back when the set opens.
- **Launch**: `stems.play { fromBeat, launch }` arms a start at the next `now` / `beat` / `bar`
  boundary of the clock that runs (`shared/golden/launch.json`). From that beat `P`, the song beat
  heard at host beat `h` is `fromBeat + (h − P)`. The start sounds on the first host sample at or
  past `P` (mid-block too), and that sample plays the file sample of `fromBeat` exactly: each start,
  loop wrap and host jump aligns the file's beat sample to the host's (under 1.5 samples from the
  ideal position, never drifting). A start armed while the stems play lets them play on until its
  boundary, as a clip launch does in Live.
- **Loop**: an optional `[startBeat, endBeat)` region of the song wraps playback on the exact sample
  the song reaches its end. Turning the loop on, off or elsewhere goes on from the song beat it is
  at; a loop that leaves that beat behind wraps it at once, to `startBeat + (beat − startBeat) mod
  length`.
- **Host loop and jumps**: the song beat follows the host's beat, so Live's loop brace and a seek
  move the stems with it, and an armed start re-quantizes from where the host went (a start due at
  the loop's end sounds at its start, on the wrap's sample). Like a clip placed at the launch beat,
  a host beat before it is silent: Live's loop going back past the launch beat is silent until the
  launch beat comes again. A host that never says it plays (Live as AU) plays while its ppq moves.
- **Tempo ramps**: a host integrates a tempo ramp inside a block, the player takes each block's
  tempo as constant. A miss of up to 16 samples is no jump: the stems carry on and catch up at 0.1 %
  speed (1.85 samples off at most for 120 to 130 BPM in 8 s in blocks of 4096).
- **Follow Live** (`stems.follow { fromBeat }`, FOLLOW LIVE in the UI, on by default): Live's play
  and stop drive the stems. On the host's first playing sample, at ppq `p` in the bar that starts at
  `b`, song beat `fromBeat + (p − b)` sounds at once, with no launch quantize and whatever played
  before (so a start from a bar line plays the start mark exactly, and the bar phase always matches
  Live's). From then on Live's beat `h` plays song beat `fromBeat + (h − b)` wherever Live goes,
  before its start point too: Live's loop brace or a jump back plays the earlier bars, as if the song
  lay on Live's timeline. When the host stops, the stems stop. `fromBeat` is the start mark (the loop's start with
  LOOP on), sent again whenever it moves. It is saved with the set, so Live's transport plays the
  stems with the plugin window closed. Off: only PLAY starts them, as below.
- **Host stopped**: the player's own clock, at the host's last tempo (the render's in the
  Standalone), plays whatever was playing or armed on from the same beat (`source: "internal"`);
  a start armed while nothing plays sounds at once. When the host starts, the start re-arms on the
  host's next bar (a pre-roll launches at 0). On its own clock the song stops at the render's end.
- **Tempo change**: until the new render arrives, playback follows at `hostBpm / renderBpm` speed
  (varispeed, 4-point Hermite interpolation), so it never leaves the grid (0.0002 samples off after
  64 bars at 126 over 124 BPM); at the render's tempo a stem is read sample for sample. The UI asks
  for a new render after 600 ms without a change, and the player swaps to it at the same song beat
  with a 10 ms crossfade.
- **Crossfades**: a jump (loop wrap, host jump, a start while playing) and a stop fade over 5 ms,
  a new render over 10 ms; a start from silence on a whole beat keeps its attack, any other enters
  over 5 ms.
- **Mix**: per stem mute, solo and gain (ramped over 10 ms); solo wins over the rest and a muted
  stem stays silent; a stem that is off for sending still plays. `st_transport` carries each stem's
  peak and RMS since the last tick.
- Closing the plugin window leaves the stems playing.
- The audio thread reads atomics only. Never lock or allocate on it (`plugin/tests/AudioThreadTests.cpp`
  counts every heap call through every case above).

## Plugin window

The WebView is the canvas' 1280 × 840, fixed. The native drag strip (`drag.set`'s chips) sits
under it, 34 px, so the window is 1280 × 874. The page's lane heads and the send row's DRAG send `drag.start`
from their mouse press: the plugin starts the OS drag while the left button is still held, from an
event like the press where the mouse is (the page's message comes after AppKit's own event). Where
that fails, the strip's chips drag the same files. C++ tells the page where the mouse is
(`st_hover`) while the window is not key, for its tooltips and for the loop it cuts as the mouse comes
to a way out. A chip whose `file` is null is still to be made: it shows, and drags once the file comes. The editor never takes the keyboard nor
brings a window forward.

## Send to Live

`POST /songs/{id}/send` renders what is missing, then asks the bridge to:

1. optionally set Live's tempo (`tempo: "song"`);
2. create one audio track per stem (named `<STEM> · <Title>`, colored like the lane), right after
   Live's selected track when `atSelected` is on (else after the last track), and a muted `FULL MIX`
   track when `fullMix` is on (the source rendered through the same map and shift). (The mock-up's
   GROUP toggle became AT SELECTED: Live's API cannot create a group track; `Track.is_grouped` and
   `group_track` are read-only.)
3. create the clips at the start beat (`afterLast` = after the set's last clip, rounded up to a bar;
   `bar1`; `playhead` = the playhead, rounded down to a bar), at `start + firstBeat` so that the
   song's bar 1 lands on a bar line of Live; when that would put the pickup bars before Live's beat 0
   (`bar1` with a pickup), the start moves later by whole bars of Live (`SendResult.startBeat` says where);
4. pin each clip's warp (`print`) or write its warp markers (`warp`);
5. with `locators`, a locator every 16 bars of the song from its first downbeat.

`target: "session"` puts each stem in a clip slot of a new scene instead, looped over the song.

**SEND = LOOP** (`range: { startBeat, endBeat }`): only the loop goes. Drawing a loop picks it, and
SONG is one click back. Every clip
holds exactly those song beats; in the Arrangement it starts at START (the range's first beat on
the start beat, so a loop drawn on bar lines lands on a bar line), in the Session it loops over
them; LOCATORS adds one locator at its start named after its bars. `print` cuts the render; `warp`
cuts the source between the range's beat times and keeps the markers inside it.

The bridge does the whole send in one undo step and makes each track whole or not at all: a track
Live refuses halfway is taken out again and the send stops there, answering with the error and the
counts of what it made. A `print` clip Live will not pin plays unwarped (right at this tempo, but it
no longer follows tempo changes) and counts in `unwarped`; Live's own tempo guess inside a render
(Auto-Warp) is taken out first. A `warp` stem's markers replace Live's own and are read back; when
they would put beat 0 before the source's first sample, the clip starts with the file so that beat
0 stays on the start beat. A `warp` stem Live will not take fails the send: a stem off the grid is
worse than none.

Drag to DAW (the lane heads and the send row's DRAG): the native drag strip drags the current
render's WAVs (the `print` files), the same files the send uses. With SEND = LOOP it drags the loop
instead: `POST /songs/{id}/clips` cuts it from the render (whole samples, no fades, so it loops
seamlessly in Live), asked for when the pointer or the focus comes to a way out (the send row, a lane's
head, the native strip, which says so with `st_strip`): a cut of 16 bars takes some 20 ms, so the files are ready before the mouse press, and a loop
only listened to leaves nothing on the disk (about 45 MB each, never deleted, since Live plays a
dropped file from where it lies). A press that comes first, with no move of the mouse heard before it,
waits for the cut and drags then, unless the button went up.

## UI

One rule makes the window: **every row is a lane**. A head of 204 px names the row in its colour, a
4 px spine lights with its state (teal: locked; a stem's level as it plays; amber: SEND can go), and
what the row holds starts at x = 208, the same line on every row from the links to SEND TO LIVE. Rows are
parted by one black line; there are no panels, cards or boxes inside boxes. Top to bottom, in the order
the work goes:

- **Header** (48 px): the mark; the links field with its +; 4 / 6 STEMS and FAST / BEST, which are how the
  next links are split (the model behind each is in its tooltip); and Live, with where its playhead is.
  That display is the bridge's button too: when Live is not reachable it says what to do, and its popover how.
- **SONGS** (56 px): the songs on their way and the ready ones, as cells: the title, and under it the tempo,
  key and length, or the stage and its bar, or why it failed with a retry. A click puts a song on screen. The ×
  and CLEAR DONE only take cells off the row: SONGS opens every song on this computer, with a search by
  title, key (`A min`, `8A`) or tempo.
- **LOCKED** (72 px): whether the song sits in the set. TEMPO and KEY, each read as the song's value →
  the one it plays at, with only what changes it beside it: LIVE / SONG, ÷2, ×2 and the beat 1 nudge; LIVE /
  PICK / SONG and the shift. GRID ± ms under LOCKED is the worst beat, and opens the grid check,
  with the song's tempo bar by bar; the song's key opens what each stem says and the 24 keys to correct it.
- **Transport** (56 px): PLAY, FOLLOW LIVE and where a start waits (NOW / BEAT / BAR), then the whole song,
  one thin wave per stem, with the loop, the playhead and the view's window (dragged to move it), then
  − + FIT.
- **Ruler** (28 px): LOOP, half, double, one length back or on, the loop before; then the bars, with the loop's
  length hung from its brace and FREE where the song has no steady tempo.
- **One lane per stem**, over half of the window: a tick (it goes to Live), its name, M, S, its semitones and, where it has
  one, its own option (FORMANT, PITCH); the head is also the handle that drags the stem to Live. Each lane is
  one strip in its stem's colour (14 % under the head, 6 % under the wave); a stem that does not sound goes
  grey, one that does not go to Live is hollow, the bars outside the loop dim. The wheel zooms around the mouse (⌘ / Ctrl with the wheel and a pinch
  too); a sideways wheel or Shift with the wheel pans. A drag on the ruler or the lanes draws a loop, its
  edges resize it, on the ruler its body moves it; a click marks where PLAY starts (unmarked, it is the first
  bar on screen), also on the loop: a press that does not move is a click.
- **SEND** (56 px), the one place that sends: SONG / LOOP in the head; then ARRANGEMENT / SESSION, where it
  starts (END, BAR 1, PLAYHEAD), PRINT / WARP, AT SELECTED, FULL MIX, LOCATORS; then the two ways out,
  DRAG (the WAVs, dropped anywhere in Live) and SEND TO LIVE, with the WAVs' folder between them.

What just happened (SENT, NOT SENT and its fix, LOOP NOT CUT) floats over the foot of the last wave: no
row moves for it and no control is ever under it. Popovers open clear of the row they belong to.

Amber is only the next step: SEND TO LIVE, or the links' + while there is no song; besides it, the mark, the
playhead and a solo. White is what is on. A disabled control keeps its place in a colour of its own.

Labels are English, tokens are the family's (`ui/src/styles/globals.css` from Effectista: Stepista
Dirección 3). Geist and Geist Mono ship in the bundle. Every control stays visible and one click
away.

## Licences

Stemista is AGPL-3.0, like Effectista and Masterista, which makes Essentia (AGPL) usable. yt-dlp
(Unlicense), python-audio-separator (MIT), Demucs (MIT), beat_this (MIT), signalsmith-stretch (MIT),
JUCE (AGPL option). Separation model weights keep their own licences: personal use; they are
downloaded on first run, never committed. No third-party audio in the repository: test signals are
synthesized.
