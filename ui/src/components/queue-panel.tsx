import type { Job, Song } from "@shared/engine-api";
import { fmtBpm, fmtDuration, shortUrl } from "../domain/format";
import { keyLabel } from "../domain/keys";
import { barProgress, isRunning, jobTitle, stagesOf, stateWord } from "../domain/queue";
import { useApp } from "../state/use-app";
import { Button, ChipButton } from "./controls/controls";
import { Close } from "./icons";

const ROW = "flex flex-col gap-1.5 rounded-[var(--stp-radius-lg)] border px-3 py-2.5";

export function JobRow({ job, song, selected }: { job: Job; song: Song | null; selected: boolean }) {
  const { actions } = useApp();
  const title = jobTitle(job);
  const word = stateWord(job);
  const remove = (
    <Button look="plain" ariaLabel={`Remove ${title} from the queue`} title={isRunning(job) ? "Stop this job and remove it" : "Remove it from the queue"} onClick={() => void actions.removeJob(job.id)} className="-my-1 -mr-1 h-5 w-5 shrink-0">
      <Close />
    </Button>
  );

  if (job.state === "ready") {
    return (
      <button
        type="button"
        aria-pressed={selected}
        aria-label={`${title}: ready${song ? `, ${fmtBpm(song.analysis.bpm)} BPM, ${keyLabel(song.analysis.key.key)}` : ""}`}
        disabled={!job.songId}
        onClick={() => job.songId && actions.selectSong(job.songId)}
        className={`${ROW} w-full cursor-pointer text-left text-[var(--foreground)] outline-none hover:brightness-115 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)]`}
        style={{ background: selected ? "var(--st-row-on)" : "#171719", borderColor: selected ? "rgba(245,158,11,0.7)" : "var(--border)" }}
      >
        <span className="flex w-full items-center justify-between gap-2">
          <span className="min-w-0 truncate text-[13px] font-semibold">{title}</span>
          <span className="shrink-0 font-mono text-[10px] font-semibold tracking-[0.12em] text-[var(--st-ok)]">{word}</span>
        </span>
        <span className="truncate font-mono text-[11px] text-[var(--st-dim)]">{shortUrl(job.url)}</span>
        {song && (
          <span className="flex items-baseline gap-3 font-mono text-[11px] text-[var(--st-soft)]">
            <span>
              {fmtBpm(song.analysis.bpm)} <span className="text-[10px] tracking-[0.12em] text-[var(--st-label)]">BPM</span>
            </span>
            <span>{keyLabel(song.analysis.key.key)}</span>
            <span className="ml-auto text-[var(--st-label)]">{fmtDuration(song.durationSec)}</span>
          </span>
        )}
      </button>
    );
  }

  const box = { background: "#171719", borderColor: "var(--border)" };
  const head = (color: string) => (
    <span className="flex items-center justify-between gap-2">
      <span className="min-w-0 truncate text-[13px] font-semibold" title={job.title ? `${job.title}\n${job.url}` : job.url}>
        {title}
      </span>
      <span className="shrink-0 font-mono text-[10px] font-semibold tracking-[0.12em]" style={{ color }}>
        {word}
      </span>
    </span>
  );

  if (isRunning(job)) {
    const progress = barProgress(job);
    return (
      <div className={ROW} style={box} aria-label={`${title}: ${job.detail ? job.detail.label : word}`}>
        {head("var(--foreground)")}
        <span className="flex h-4 items-center gap-2 font-mono text-[11px] tracking-[0.04em]">
          {job.detail ? (
            <span className="min-w-0 truncate" style={{ color: "var(--foreground)" }} title={job.detail.label}>
              {job.detail.label}
            </span>
          ) : (
            stagesOf(job).map((st) => (
              <span key={st.label} style={{ color: st.phase === "done" ? "var(--st-ok)" : st.phase === "now" ? "var(--foreground)" : "var(--st-dim)" }}>
                {st.label}
              </span>
            ))
          )}
          <span className="ml-auto">{remove}</span>
        </span>
        <span role="progressbar" aria-label={`${title} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(progress * 100)} className="block h-[3px] overflow-hidden rounded-[2px]" style={{ background: "var(--display)" }}>
          <span className="block h-full" style={{ width: `${progress * 100}%`, background: "var(--foreground)" }} />
        </span>
      </div>
    );
  }

  if (job.state === "queued") {
    return (
      <div className={ROW} style={box}>
        {head("var(--st-label)")}
        <span className="flex h-4 items-center justify-between gap-2">
          <span className="min-w-0 truncate font-mono text-[11px] text-[var(--st-dim)]">{job.title ? shortUrl(job.url) : "NO TITLE YET"}</span>
          {remove}
        </span>
      </div>
    );
  }

  // failed or canceled
  const failed = job.state === "failed";
  return (
    <div className={ROW} style={box}>
      {head(failed ? "var(--st-bad)" : "var(--st-label)")}
      <span className="flex items-center justify-between gap-2">
        <span className={`min-w-0 text-[12px] leading-[1.3] text-[var(--st-label)] ${failed ? "line-clamp-2" : "truncate"}`} title={job.error ?? undefined}>
          {failed ? (job.error ?? "Failed") : shortUrl(job.url)}
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {remove}
          <ChipButton onClick={() => void actions.retryJob(job.id)} ariaLabel={`Retry ${title}`}>
            RETRY
          </ChipButton>
        </span>
      </span>
    </div>
  );
}
