// How numbers read on the screen: tempos, times, positions, errors, links and paths.

/** "124.00". */
export const fmtBpm = (bpm: number): string => bpm.toFixed(2);

/** "6:12"; "1:02:03" past the hour. */
export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

/**
 * Live's position readout, "39.2.3": bar, beat and sixteenth, each from 1. `ppq` counts quarter notes
 * from bar 1; a beat is the signature's denominator. Live's pre-roll (a negative ppq) reads as bar 1.
 */
export function fmtPosition(ppq: number, sig: readonly [number, number]): string {
  const [num, den] = sig;
  const beatLen = 4 / (den || 4);
  const barLen = (num || 4) * beatLen;
  const q = Math.max(0, ppq) + 1e-9;
  const bar = Math.floor(q / barLen) + 1;
  const inBar = q - (bar - 1) * barLen;
  const beat = Math.floor(inBar / beatLen) + 1;
  const sixteenth = Math.floor(((inBar % beatLen) / beatLen) * 4) + 1;
  return `${bar}.${beat}.${sixteenth}`;
}

/** "+38 ms", "−4 ms", "0.6 ms": whole milliseconds from 10 up, tenths under. */
export function fmtMs(ms: number, signed = false): string {
  const a = Math.abs(ms);
  const n = a >= 10 ? Math.round(a).toString() : a.toFixed(1);
  const sign = signed && ms > 0.05 ? "+" : signed && ms < -0.05 ? "−" : "";
  return `${sign}${n} ms`;
}

/** "+0.31 %", "−1.20 %", "0.00 %". */
export function fmtPercent(p: number): string {
  const r = Math.round(p * 100) / 100;
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toFixed(2)} %`;
}

/** "±0.41". */
export const fmtDrift = (bpm: number): string => `±${Math.abs(bpm).toFixed(2)}`;

/** "0.93". */
export const fmtStrength = (s: number): string => s.toFixed(2);

/**
 * A link whose title is not known yet, "youtu.be/Qx7…f2": YouTube's own short form with the video id cut
 * to its first three and last two characters, so it fits the narrowest cell of the row.
 */
export function shortUrl(url: string): string {
  const bare = url.trim().replace(/^[a-z]+:\/\//i, "").replace(/^(www|m)\./i, "");
  const id = (bare.match(/^[\w.]*youtube\.com\/[^?]*\?(?:.*&)?v=([\w-]+)/) ?? bare.match(/^(?:youtu\.be|[\w.]*youtube\.com\/(?:shorts|live|embed))\/([\w-]+)/))?.[1];
  if (id) return `youtu.be/${id.length > 7 ? `${id.slice(0, 3)}…${id.slice(-2)}` : id}`;
  return bare.length > 32 ? `${bare.slice(0, 31)}…` : bare;
}

/** "/home/producer/Music/Stemista/Night Shift" (or under /Users) reads "~/Music/Stemista/Night Shift", and
 *  Windows' "C:\\Users\\producer\\Music\\Stemista" reads "~\\Music\\Stemista". */
export const homePath = (path: string): string =>
  path
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/i, "~");

/** The folder a file is in, with either separator. */
export const folderOf = (file: string): string => file.replace(/[\\/][^\\/]*$/, "") || "/";

/** "1 STEM", "3 STEMS". */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "S"}`;

/** An error's message closed with a full stop, so that its fix can follow it. */
export const sentence = (text: string): string => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
