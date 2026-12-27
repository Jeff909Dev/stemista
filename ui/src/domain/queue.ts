// The QUEUE's rows: what each job's state reads as, its stages and its progress.

import type { Job, JobState } from "@shared/engine-api";
import { shortUrl } from "./format";

export const RUNNING_STATES: readonly JobState[] = ["downloading", "separating", "analyzing"];

export const isRunning = (job: Pick<Job, "state">): boolean => RUNNING_STATES.includes(job.state);
/** Queued or running: the engine still works on it, so the queue polls fast. */
export const isActive = (job: Pick<Job, "state">): boolean => job.state === "queued" || isRunning(job);
/** CLEAR DONE removes these. */
export const isDone = (job: Pick<Job, "state">): boolean => job.state === "ready" || job.state === "canceled";

/** A row's name: the video's title once it arrived, the link before. */
export const jobTitle = (job: Pick<Job, "title" | "url">): string => job.title?.trim() || shortUrl(job.url);

/** The three stages a running row shows, in order, and the share of the whole each one takes. */
export const STAGES = [
  { state: "downloading", label: "DOWNLOAD", from: 0, to: 0.2 },
  { state: "separating", label: "SPLIT", from: 0.2, to: 0.8 },
  { state: "analyzing", label: "ANALYZE", from: 0.8, to: 1 },
] as const satisfies readonly { state: JobState; label: string; from: number; to: number }[];

export type StageView = { label: string; phase: "done" | "now" | "next" };

export function stagesOf(job: Pick<Job, "state">): StageView[] {
  const at = STAGES.findIndex((s) => s.state === job.state);
  const done = job.state === "ready";
  return STAGES.map((s, i) => ({ label: s.label, phase: done || (at >= 0 && i < at) ? "done" : i === at ? "now" : "next" }));
}

/** 0..1 of the whole job: the stage's share, filled by the progress the engine reports inside it. */
export function overallProgress(job: Pick<Job, "state" | "progress">): number {
  if (job.state === "ready") return 1;
  const stage = STAGES.find((s) => s.state === job.state);
  if (!stage) return 0;
  const p = Math.max(0, Math.min(1, job.progress));
  return stage.from + (stage.to - stage.from) * p;
}

/** What a running row's bar fills: a sub-step's own progress while it lasts (the first BEST job's model
    download), else the whole job's. */
export function barProgress(job: Pick<Job, "state" | "progress" | "detail">): number {
  return job.detail ? Math.max(0, Math.min(1, job.detail.progress)) : overallProgress(job);
}

/** Why a job failed, in the few words a row holds (the whole reason is its tooltip): "Age-restricted" of "This video is age-restricted and YouTube asks to sign in". */
export function shortReason(error: string): string {
  const said = error.trim().replace(/^(This video is|The download failed:)\s+/i, "").split(/\s+and YouTube\s/)[0]!;
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/** "62 %". */
export const fmtProgress = (p: number): string => `${Math.floor(Math.max(0, Math.min(1, p)) * 100)} %`;

/** The word at a row's right: READY, 62 %, QUEUED #2, FAILED, CANCELED. */
export function stateWord(job: Pick<Job, "state" | "progress" | "position"> & Partial<Pick<Job, "detail">>): string {
  switch (job.state) {
    case "ready":
      return "READY";
    case "queued":
      return job.position ? `QUEUED #${job.position}` : "QUEUED";
    case "failed":
      return "FAILED";
    case "canceled":
      return "CANCELED";
    default:
      return fmtProgress(job.detail ? job.detail.progress : overallProgress(job));
  }
}

/** What the text the producer pasted holds: its links, split on spaces and new lines. */
export const linksIn = (text: string): string[] => text.split(/\s+/).filter((w) => /^(https?:\/\/)?([\w-]+\.)*(youtube\.com|youtu\.be)\//i.test(w));

/** Whitespace of a paste (new lines from a list of links) folded into single spaces, for the one-line field. */
export const foldPaste = (text: string): string => text.replace(/\s+/g, " ").trim();
