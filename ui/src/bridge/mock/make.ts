// What the mock engine makes: songs whose beats drift like a hand-played track, their analysis
// derived from those beats as the engine derives it, the stems' peaks (shaped like the mock-up's
// lanes), and renders with a grid check measured on the beats. Everything is seeded, so a scene
// looks the same on every run.

import { LAYOUTS, type Layout, type StemId } from "@shared/contract";
import type { Analysis, GridCheck, Key, KeyResult, Quality, Render, RenderRequest, Song, TempoPoint } from "@shared/engine-api";
import { downbeatIndex, makeBeatToSec } from "../../domain/grid";
import { camelot, keyShift } from "../../domain/keys";

export const HOME = "/home/producer";
export const STEMS_FOLDER = "~/Music/Stemista";
export const SAMPLE_RATE = 48000;

/** mulberry32, the mock-up's generator. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A number from a string, for seeds and ids. */
export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
}

/** A stem's loudness at a song beat, the mock-up's shapes: phrases for vocals, kick-hat-clap for drums. */
export function amp(stem: StemId, beat: number, r: () => number): number {
  const b = ((beat % 64) + 64) % 64;
  const ph = b % 1;
  const bar = Math.floor(b / 4);
  switch (stem) {
    case "vocals": {
      const inPhrase = bar < 12 ? b % 8 < 6.25 : b % 4 < 1.6;
      if (!inPhrase) return 0.02 + 0.03 * r();
      return (0.35 + 0.5 * Math.abs(Math.sin(b * Math.PI * 1.5 + r() * 0.5))) * (0.75 + 0.25 * r());
    }
    case "drums": {
      const kick = Math.exp(-ph * 7) * 0.95;
      const hat = Math.exp(-((ph + 0.5) % 1) * 9) * 0.38;
      const clap = Math.floor(b) % 2 === 1 ? Math.exp(-ph * 5) * 0.55 : 0;
      return Math.max(kick, hat, clap) + 0.08 * r();
    }
    case "bass":
      return 0.18 + 0.62 * Math.exp(-((ph + 0.5) % 1) * 3.2) + 0.05 * r();
    case "piano":
      return 0.1 + 0.6 * Math.exp(-((b + 0.5) % 2) * 2.4) * (0.7 + 0.3 * r());
    case "guitar":
      return 0.08 + 0.32 * Math.exp(-((b * 4) % 1) * 4) * (0.4 + 0.6 * r());
    case "other":
      return 0.28 + 0.1 * Math.sin(b * 0.4) + 0.35 * Math.exp(-((b + 0.5) % 2) * 4) + 0.06 * r();
  }
}

/** Least squares over beats k = 0.. of the downbeat on: the straight grid that fits them best. */
function fitGrid(times: readonly number[]): { offset: number; step: number } {
  const n = times.length;
  if (n < 2) return { offset: times[0] ?? 0, step: 0.5 };
  const mk = (n - 1) / 2;
  const mt = times.reduce((a, b) => a + b, 0) / n;
  let cov = 0;
  let varK = 0;
  times.forEach((t, k) => {
    cov += (k - mk) * (t - mt);
    varK += (k - mk) ** 2;
  });
  const step = cov / varK;
  return { offset: mt - step * mk, step };
}

/** The analysis's grid fields, from the beats and where the first downbeat is: what the engine derives. */
export function gridFrom(beats: number[], i0: number): Omit<Analysis, "key"> {
  const from = beats.slice(i0);
  const { step } = fitGrid(from);
  const bpm = Math.round((60 / step) * 100) / 100;
  const bars = Math.floor(from.length / 4);
  const tempoCurve: TempoPoint[] = [];
  // Each bar's tempo: the slope fitted through its beats and the next downbeat, so one hit early or
  // late does not read as a tempo change.
  for (let b = 0; b < bars; b++) {
    const span = from.slice(b * 4, b * 4 + 5);
    const local = span.length >= 2 ? fitGrid(span).step : step;
    tempoCurve.push({ bar: b + 1, bpm: Math.round((60 / local) * 1000) / 1000 });
  }
  const driftBpm = Math.round(Math.max(0, ...tempoCurve.map((p) => Math.abs(p.bpm - bpm))) * 100) / 100;
  const firstDownbeatSec = beats[i0] ?? 0;
  const barSec = 4 * step;
  return {
    bpm,
    beatsPerBar: 4,
    beats,
    downbeats: from.filter((_, k) => k % 4 === 0),
    firstDownbeatSec,
    preBars: firstDownbeatSec > 0.001 ? Math.ceil(firstDownbeatSec / barSec) : 0,
    bars,
    tempoCurve,
    driftBpm,
    gridConfidence: 0.97,
  };
}

export type SongSpec = {
  id: string;
  title: string;
  url: string;
  bpm: number;
  bars: number;
  key: Key;
  layout: Layout;
  quality?: Quality;
  /** How far the tempo wanders: 1 is a hand-played house record, 0 a machine. */
  wander?: number;
  /** Key detection: strength and the stems that vote for another key. */
  strength?: number;
  alternative?: { key: Key; strength: number };
  disagree?: StemId[];
  firstDownbeatSec?: number;
  /** Bar ranges with no drum hit (Analysis.freeBars): the drums are silent there and the tempo wanders freely. */
  freeBars?: [number, number][];
  splitSec?: number;
  createdAt?: string;
};

const CHROMA_SHAPE: Record<"minor" | "major", number[]> = {
  // Weight of each scale degree's pitch class from the tonic: the tonic loudest, then the fifth and the third.
  minor: [1.0, 0.1, 0.45, 0.8, 0.12, 0.55, 0.1, 0.85, 0.4, 0.18, 0.5, 0.2],
  major: [1.0, 0.1, 0.5, 0.12, 0.8, 0.45, 0.1, 0.85, 0.12, 0.5, 0.15, 0.4],
};

export function chromaOf(key: Key): number[] {
  const shape = CHROMA_SHAPE[key.mode];
  return Array.from({ length: 12 }, (_, pc) => shape[(((pc - key.root) % 12) + 12) % 12]!);
}

const confidenceOf = (strength: number, disagree: number): KeyResult["confidence"] => {
  const level = strength >= 0.9 ? 2 : strength >= 0.75 ? 1 : 0;
  return (["low", "medium", "high"] as const)[Math.max(0, level - disagree)]!;
};

export function keyResult(detected: Key, spec: Pick<SongSpec, "strength" | "alternative" | "disagree" | "layout">, override: Key | null = null): KeyResult {
  const strength = spec.strength ?? 0.93;
  const disagree = spec.disagree ?? [];
  const relative: Key = detected.mode === "minor" ? { root: (detected.root + 3) % 12, mode: "major" } : { root: (detected.root + 9) % 12, mode: "minor" };
  const alternative = spec.alternative ?? { key: relative, strength: Math.round((strength - 0.22) * 100) / 100 };
  // Every stem but DRUMS votes: the harmonic stems the key is read on.
  const harmonic = LAYOUTS[spec.layout].filter((s) => s !== "drums");
  const votes = harmonic.map((stem, i) => ({
    stem,
    key: disagree.includes(stem) ? alternative.key : detected,
    strength: Math.round((strength - 0.04 * i) * 100) / 100,
  }));
  const key = override ?? detected;
  return {
    key,
    detected,
    camelot: camelot(key),
    strength,
    confidence: confidenceOf(strength, disagree.length),
    alternative,
    votes,
    chroma: chromaOf(detected),
    override,
  };
}

/**
 * Beat times of a hand-played track at `bpm`, off a straight grid by: a slow push and pull that peaks
 * around bar 64 (the drummer rushing into a breakdown), two swells of about 20 and 8 bars, a small
 * random walk bar to bar, and each beat a hair early or late. `wander` scales it all; 0 is a machine.
 */
function driftingBeats(spec: SongSpec): { beats: number[]; i0: number } {
  const r = rng(hash(spec.id) ^ 7);
  const wander = spec.wander ?? 1;
  const step = 60 / spec.bpm;
  const first = spec.firstDownbeatSec ?? 0.2;
  const peak = Math.min(64, spec.bars / 3);
  let walk = 0;
  const raw: number[] = [];
  for (let k = 0; k <= spec.bars * 4; k++) {
    const bar = k / 4;
    if (k % 4 === 0) walk += (r() + r() + r() - 1.5) * 0.0012;
    const bump = 0.038 * Math.exp(-(((bar - peak) / 30) ** 2));
    // Inside a FREE range the playing wanders far off the grid, easing in and out at its edges so the
    // bars around it keep their tempo.
    const freeWander = (spec.freeBars ?? []).reduce((sum, [a, b]) => {
      const u = (bar + 1 - a) / (b - a + 1);
      return u > 0 && u < 1 ? sum + 0.12 * Math.sin(Math.PI * u) ** 2 * Math.sin(bar * 0.45) : sum;
    }, 0);
    const swells = 0.0085 * Math.sin(bar * 0.31 + 0.8) + 0.0016 * Math.sin(bar * 0.79 + 2.1) + freeWander;
    const feel = (r() - 0.5) * 0.002;
    raw.push(first + k * step + wander * (bump + swells + walk + feel));
  }
  const pickup: number[] = [];
  for (let t = first - step; t >= 0; t -= step) pickup.unshift(Math.round(t * 1e4) / 1e4);
  // Fitted, then scaled about the first downbeat so the least-squares tempo is exactly the one asked for.
  const scale = fitGrid(raw).step / step;
  const beats = [...pickup, ...raw.map((t) => Math.round((first + (t - first) / scale) * 1e4) / 1e4)];
  return { beats, i0: pickup.length };
}

export function makeSong(spec: SongSpec): Song {
  const { beats, i0 } = driftingBeats(spec);
  const all = gridFrom(beats, i0);
  // As the engine: with FREE bars, the tempo and its drift describe only the bars outside them.
  const free = spec.freeBars ?? [];
  const held = all.tempoCurve.filter((p) => !free.some(([a, b]) => p.bar >= a && p.bar <= b));
  const grid = free.length && held.length ? { ...all, bpm: spec.bpm, driftBpm: Math.round(Math.max(...held.map((p) => Math.abs(p.bpm - spec.bpm))) * 100) / 100 } : all;
  const folder = `${HOME}/Music/Stemista/${spec.title.replace(/[/:]/g, "-")}`;
  const lastBeat = beats[beats.length - 1] ?? 0;
  return {
    id: spec.id,
    title: spec.title,
    url: spec.url,
    durationSec: Math.round((lastBeat - 1) * 100) / 100,
    sampleRate: SAMPLE_RATE,
    layout: spec.layout,
    quality: spec.quality ?? "best",
    folder,
    source: `${folder}/source.wav`,
    stems: LAYOUTS[spec.layout].map((stem) => ({ stem, file: `${folder}/stems/${stem}.wav` })),
    analysis: { ...grid, key: keyResult(spec.key, spec), freeBars: spec.freeBars ?? [] },
    splitSec: spec.splitSec ?? 48,
    createdAt: spec.createdAt ?? "2026-12-12T18:00:00Z",
  };
}

/** Song beat of a time in the source, the inverse of makeBeatToSec. */
function makeSecToBeat(analysis: Analysis): (sec: number) => number {
  const toSec = makeBeatToSec(analysis);
  const i0 = downbeatIndex(analysis);
  const { beats } = analysis;
  return (sec) => {
    let lo = 0;
    let hi = beats.length - 1;
    if (sec <= (beats[0] ?? 0) || sec >= (beats[hi] ?? 0)) {
      const step = 60 / analysis.bpm;
      return sec <= (beats[0] ?? 0) ? -i0 + (sec - (beats[0] ?? 0)) / step : hi - i0 + (sec - (beats[hi] ?? 0)) / step;
    }
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((beats[mid] ?? 0) <= sec) lo = mid;
      else hi = mid;
    }
    const a = toSec(lo - i0);
    const b = toSec(hi - i0);
    return lo - i0 + (sec - a) / (b - a || 1);
  };
}

/** 0 for DRUMS inside the song's free-tempo bars (no drum hit there), else 1. */
function drumsHere(song: Song, stem: StemId, beat: number): number {
  if (stem !== "drums") return 1;
  const bar = Math.floor(beat / 4) + 1;
  return (song.analysis.freeBars ?? []).some(([a, b]) => bar >= a && bar <= b) ? 0 : 1;
}

/** GET /songs/{id}/peaks: `points` peaks spread over the source, 0..1, quiet before the first downbeat. */
export function peaksOf(song: Song, stem: StemId, points: number): number[] {
  const r = rng(hash(`${song.id}/${stem}`));
  const toBeat = makeSecToBeat(song.analysis);
  const out: number[] = [];
  for (let i = 0; i < points; i++) {
    const sec = ((i + 0.5) / points) * song.durationSec;
    const beat = toBeat(sec);
    const intro = beat < 0 ? 0.25 : 1;
    const a = Math.max(0.02, Math.min(1, amp(stem, beat, r) * intro * drumsHere(song, stem, beat)));
    out.push(Math.round(a * 1000) / 1000);
  }
  return out;
}

/**
 * GET /songs/{id}/peaks?renderId=: the render file's peaks, on its straight grid: file sample 0 is song
 * beat `firstBeat`, and the file is `beats` long at the render's tempo.
 */
export function peaksOfRender(song: Song, render: Render, stem: StemId, points: number): number[] {
  const r = rng(hash(`${song.id}/${stem}/${render.id}`));
  const out: number[] = [];
  for (let i = 0; i < points; i++) {
    const beat = render.firstBeat + ((i + 0.5) / points) * render.beats;
    const tail = beat >= song.analysis.bars * 4 ? 0.1 : 1;
    const intro = beat < 0 ? 0.25 : 1;
    out.push(Math.round(Math.max(0.02, Math.min(1, amp(stem, beat, r) * intro * tail * drumsHere(song, stem, beat))) * 1000) / 1000);
  }
  return out;
}

/**
 * The worst bar of the song against a straight grid at its average tempo ("UNLOCKED"), and what the
 * render leaves of it ("LOCKED"): Signalsmith's segment rounding, well under a millisecond.
 */
export function gridCheckOf(song: Song, request: RenderRequest): GridCheck {
  const { beats } = song.analysis;
  const i0 = downbeatIndex(song.analysis);
  const from = beats.slice(i0);
  const { offset, step } = fitGrid(from);
  let worst = 0;
  let worstErr = -1;
  for (let b = 0; b < Math.floor(from.length / 4); b++) {
    for (let j = 0; j < 4; j++) {
      const k = b * 4 + j;
      const err = Math.abs((from[k] ?? 0) - (offset + k * step));
      if (err > worstErr) {
        worstErr = err;
        worst = b;
      }
    }
  }
  const unlockedMs = [0, 1, 2, 3].map((j) => {
    const k = worst * 4 + j;
    return Math.round(((from[k] ?? 0) - (offset + k * step)) * 10000) / 10;
  });
  const r = rng(hash(`${song.id}/${request.bpm}/${request.shift}`));
  const lockedMs = [0, 1, 2, 3].map(() => Math.round((0.1 + r() * 0.5) * 10) / 10);
  return { bar: worst + 1, unlockedMs, lockedMs, maxLockedMs: Math.max(...lockedMs) };
}

/** A render's id: the song's grid and the request, as the engine's cache names it. */
export function renderIdOf(song: Song, request: RenderRequest): string {
  const a = song.analysis;
  return `r${hash(JSON.stringify([song.id, a.bpm, a.firstDownbeatSec, a.beats.length, request])).toString(16).padStart(8, "0")}`;
}

export function makeRender(song: Song, request: RenderRequest): Render {
  const id = renderIdOf(song, request);
  const a = song.analysis;
  const firstBeat = -a.preBars * 4;
  const files = request.stems.map((stem) => ({ stem, file: `${song.folder}/renders/${id}/${stem}.wav` }));
  const i0 = downbeatIndex(a);
  return {
    id,
    bpm: Math.round(request.bpm * 100) / 100,
    shift: request.shift,
    method: request.method,
    firstBeat,
    beats: (a.preBars + a.bars) * 4 + 4,
    files,
    warpMarkers: request.method === "warp" ? a.beats.map((t, i) => [i - i0 - firstBeat, t] as [number, number]) : null,
    gridCheck: gridCheckOf(song, request),
  };
}

/** The key match the engine would apply, for scenes that start with a render loaded. */
export const shiftFor = (song: Song, target: Key): number => keyShift(song.analysis.key.key, target);
