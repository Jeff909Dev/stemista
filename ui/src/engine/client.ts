import type { EngineMethod, StemId } from "@shared/contract";
import type { ClipRequest, ClipSet, GridFix, Health, Job, JobsAdded, JobsRequest, Key, LiveState, Render, RenderRequest, SendRequest, SendResult, Settings, Song } from "@shared/engine-api";
import { parse, type Parser } from "../lib/parse";
import type { Send } from "../bridge/types";
import {
  parseClipSet,
  parseErrorReply,
  parseHealth,
  parseJob,
  parseJobs, parseJobsAdded,
  parseLiveState,
  parseOk,
  parsePeaks,
  parseRender,
  parseSendResult,
  parseSettings,
  parseSong,
  parseSongs,
} from "./parse";

/** What every failure says: the engine's message and its fix, or one written here. */
export type EngineError = { message: string; fix: string | null; status: number | null };

export type EngineResult<T> = { ok: true; value: T } | { ok: false; error: EngineError };

/**
 * The engine's HTTP API (shared/engine-api.ts), each call one `engine` command through the plugin,
 * each reply parsed at this boundary. A failure comes back as the engine's `{ error, fix }`, or as one
 * built here when the plugin or the reply failed, so every caller handles one error shape.
 */
export function createEngineClient(send: Send) {
  async function request<T>(method: EngineMethod, path: string, parser: Parser<T>, body?: unknown): Promise<EngineResult<T>> {
    const reply = await send({ type: "engine", method, path, ...(body === undefined ? {} : { body }) });
    if (!reply.ok) return { ok: false, error: { message: reply.error, fix: null, status: null } };
    if (reply.status >= 400) {
      const failure = parse(parseErrorReply, reply.json);
      return failure.ok
        ? { ok: false, error: { message: failure.value.error, fix: failure.value.fix, status: reply.status } }
        : { ok: false, error: { message: `The engine answered ${method} ${path} with ${reply.status}.`, fix: null, status: reply.status } };
    }
    const parsed = parse(parser, reply.json);
    return parsed.ok ? parsed : { ok: false, error: { message: `The engine's reply to ${method} ${path} did not parse: ${parsed.error}.`, fix: null, status: reply.status } };
  }

  const id = encodeURIComponent;
  const pick =
    <P, T>(page: Parser<P>, get: (p: P) => T): Parser<T> =>
    (v, path) =>
      get(page(v, path));

  return {
    health: (): Promise<EngineResult<Health>> => request("GET", "/health", parseHealth),
    live: (): Promise<EngineResult<LiveState>> => request("GET", "/live", parseLiveState),
    settings: (): Promise<EngineResult<Settings>> => request("GET", "/settings", parseSettings),
    putSettings: (settings: Settings): Promise<EngineResult<Settings>> => request("PUT", "/settings", parseSettings, settings),
    addJobs: (body: JobsRequest): Promise<EngineResult<JobsAdded>> => request("POST", "/jobs", parseJobsAdded, body),
    jobs: (): Promise<EngineResult<Job[]>> => request("GET", "/jobs", pick(parseJobs, (p) => p.jobs)),
    retryJob: (jobId: string): Promise<EngineResult<Job>> => request("POST", `/jobs/${id(jobId)}/retry`, parseJob),
    removeJob: (jobId: string): Promise<EngineResult<{ ok: true }>> => request("DELETE", `/jobs/${id(jobId)}`, parseOk),
    clearDone: (): Promise<EngineResult<Job[]>> => request("POST", "/jobs/clear-done", pick(parseJobs, (p) => p.jobs)),
    songs: (): Promise<EngineResult<Song[]>> => request("GET", "/songs", pick(parseSongs, (p) => p.songs)),
    song: (songId: string): Promise<EngineResult<Song>> => request("GET", `/songs/${id(songId)}`, parseSong),
    fixGrid: (songId: string, op: GridFix["op"]): Promise<EngineResult<Song>> => request("PATCH", `/songs/${id(songId)}/grid`, parseSong, { op } satisfies GridFix),
    fixKey: (songId: string, key: Key | null): Promise<EngineResult<Song>> => request("PATCH", `/songs/${id(songId)}/key`, parseSong, { key }),
    render: (songId: string, body: RenderRequest): Promise<EngineResult<Render>> => request("POST", `/songs/${id(songId)}/render`, parseRender, body),
    send: (songId: string, body: SendRequest): Promise<EngineResult<SendResult>> => request("POST", `/songs/${id(songId)}/send`, parseSendResult, body),
    /** A loop cut from a render, one WAV per stem, for DRAG with SEND LOOP. */
    clips: (songId: string, body: ClipRequest): Promise<EngineResult<ClipSet>> => request("POST", `/songs/${id(songId)}/clips`, parseClipSet, body),
    /** 0..1 over the source stem, or over the render's file when `renderId` is given (its straight grid). */
    peaks: (songId: string, stem: StemId, points: number, renderId: string | null = null): Promise<EngineResult<number[]>> =>
      request("GET", `/songs/${id(songId)}/peaks?stem=${id(stem)}&points=${points}${renderId ? `&renderId=${id(renderId)}` : ""}`, pick(parsePeaks, (p) => p.peaks)),
  };
}

export type EngineClient = ReturnType<typeof createEngineClient>;
