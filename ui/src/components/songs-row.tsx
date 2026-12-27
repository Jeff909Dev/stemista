import type { Job, Song } from "@shared/engine-api";
import { useEffect, useMemo, useRef, type ReactNode, type WheelEvent, useState } from "react";
import { fmtBpm, fmtDuration, homePath, sentence } from "../domain/format";
import { keyLabel } from "../domain/keys";
import { barProgress, fmtProgress, isDone, isRunning, jobTitle, shortReason, stagesOf, stateWord } from "../domain/queue";
import { defaultStemsFolder, fileManager } from "../lib/platform";
import { songOf } from "../state/derive";
import { valueOf } from "../state/model";
import { useApp, useAppState } from "../state/use-app";
import { Button } from "./controls/controls";
import { Chevron, Close, Folder, Retry, Sounding } from "./icons";
import { SongList } from "./song-list";
import { NAME, Row, surfaceOf, tint } from "./row";

/** The chosen song's cell opens into the lock row under it: the same colour, no line between. */
const CHOSEN = tint("var(--st-ok)", 7);

/**
 * The songs at hand, side by side, the newest links first: the one on screen, the ones being split and the ones
 * ready to hear. SONGS opens every song on this computer. The row's folder is the song's on screen.
 */
export function SongsRow() {
  const s = useAppState();
  const { actions } = useApp();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const jobs = valueOf(s.jobs) ?? [];
  const song = songOf(s);
  const folder = song?.folder ?? valueOf(s.settings)?.stemsFolder ?? null;
  const playing = s.plugin?.player && s.plugin.player.status !== "stopped" ? s.plugin.player.songId : null;
  // A song picked from the list, or whose row was cleared, still has its cell.
  const alone = song && !jobs.some((j) => j.songId === song.id) ? song : null;
  const anySong = Object.keys(s.songs).length > 0 || jobs.length > 0;

  const strip = useRef<HTMLUListElement>(null);
  useEffect(() => {
    strip.current?.querySelector('[data-chosen="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [s.options.songId]);
  const onWheel = (e: WheelEvent<HTMLUListElement>) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
  };

  return (
    <Row
      label="Queue"
      height={56}
      surface={surfaceOf(null)}
      headClass="items-center gap-1"
      head={
        <>
          <button
            ref={trigger}
            type="button"
            disabled={!anySong}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label="All songs"
            title="Every song on this computer"
            onClick={() => setOpen((o) => !o)}
            className={`st-press st-focus -ml-1.5 flex h-7 items-center gap-1 rounded-[var(--stp-radius-sm)] px-1.5 ${NAME}`}
            style={{ color: anySong ? "#ffffff" : "var(--st-label)" }}
          >
            SONGS
            <Chevron />
          </button>
          <Button disabled={!jobs.some(isDone)} onClick={() => void actions.clearDone()} ariaLabel="Clear the ready and canceled songs from the row" title="Take the ready songs off the row (they stay in SONGS)" className="ml-auto h-7 px-1">
            CLEAR DONE
          </Button>
          <Button
            disabled={!folder}
            onClick={() => folder && actions.reveal(folder)}
            ariaLabel={song ? `Show ${song.title}'s folder in ${fileManager()}` : `Show the stems folder in ${fileManager()}`}
            title={folder ? homePath(folder) : defaultStemsFolder()}
            className="h-7 w-7"
          >
            <Folder />
          </Button>
          {open && <SongList anchor={trigger} onClose={() => setOpen(false)} />}
        </>
      }
    >
      <ul ref={strip} aria-label="Jobs" onWheel={onWheel} className="absolute inset-x-0 top-0 -bottom-px m-0 flex list-none overflow-x-auto overflow-y-hidden p-0 [scrollbar-width:none]">
        {s.jobs.status === "failed" && !jobs.length && !song && (
          <li role="alert" className="flex items-center px-3 text-[12px] text-[var(--st-bad-ink)]">
            {s.jobs.error.fix ? `${sentence(s.jobs.error.message)} ${s.jobs.error.fix}` : s.jobs.error.message}
          </li>
        )}
        {alone && <SongCell song={alone} title={alone.title} chosen sounding={playing === alone.id} />}
        {jobs.map((job) => (
          <JobCell key={job.id} job={job} song={job.songId ? (s.songs[job.songId] ?? null) : null} chosen={!!job.songId && job.songId === s.options.songId} sounding={!!job.songId && playing === job.songId} />
        ))}
      </ul>
    </Row>
  );
}

const CELL = "relative flex min-w-[156px] max-w-[288px] flex-1 basis-0 flex-col justify-center gap-[7px] px-3";
const META = "flex h-3 items-center gap-2 font-mono text-[11px] font-medium whitespace-nowrap";

/** One song in the row: its title, one line under it, and what can be done with it at the right. */
function Cell({ chosen = false, title, ink, hint, meta, metaInk, progress, actions, children }: { chosen?: boolean; title: ReactNode; ink: string; hint?: string; meta: ReactNode; metaInk?: string; progress?: number; actions?: ReactNode; children?: ReactNode }) {
  return (
    <li
      data-chosen={chosen}
      // The song on screen never scrolls out of the row: past either edge it stays there, over the others.
      className={chosen ? `${CELL} !sticky inset-x-0 z-[2] min-w-[288px]` : `${CELL} mb-px border-r border-black`}
      style={chosen ? { background: CHOSEN, boxShadow: "inset 0 2px 0 #ffffff" } : undefined}
    >
      {children}
      <span title={hint} className={`flex min-w-0 items-center gap-1.5 text-[13px] leading-4 font-semibold ${hint ? "" : "pointer-events-none"} ${actions ? "pr-4" : ""}`} style={{ color: ink }}>
        {title}
      </span>
      <span className={`pointer-events-none ${META}`} style={{ color: metaInk ?? "var(--st-label)" }}>
        {meta}
      </span>
      {actions}
      {progress !== undefined && (
        <span role="progressbar" aria-label={`${hint ?? "Song"} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(progress * 100)} className="absolute bottom-0 left-0 h-[3px]" style={{ width: `${progress * 100}%`, background: "var(--foreground)" }} />
      )}
    </li>
  );
}

/** A song that is ready: its cell is one button that puts it on screen. */
function SongCell({ song, title, songId, chosen, sounding, actions }: { song: Song | null; title: string; songId?: string; chosen: boolean; sounding: boolean; actions?: ReactNode }) {
  const app = useApp();
  const id = song?.id ?? songId;
  return (
    <Cell
      chosen={chosen}
      ink={chosen ? "#ffffff" : "var(--foreground)"}
      actions={actions}
      title={
        <>
          {sounding && !chosen && <Sounding />}
          {chosen ? <h2 className="m-0 min-w-0 truncate text-[13px] leading-4 font-semibold">{title}</h2> : <span className="min-w-0 truncate">{title}</span>}
        </>
      }
      meta={
        song ? (
          <>
            <span>{fmtBpm(song.analysis.bpm)}</span>
            <span>{keyLabel(song.analysis.key.key)}</span>
            <span className="ml-auto">{fmtDuration(song.durationSec)}</span>
          </>
        ) : (
          "READY"
        )
      }
    >
      <button
        type="button"
        aria-pressed={chosen}
        aria-label={`${title}: ready${song ? `, ${fmtBpm(song.analysis.bpm)} BPM, ${keyLabel(song.analysis.key.key)}` : ""}${sounding ? ", playing" : ""}`}
        title={title}
        disabled={!id}
        onClick={() => id && app.actions.selectSong(id)}
        className="st-press absolute inset-0 border-0 bg-transparent outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-[var(--accent)]"
      />
    </Cell>
  );
}

function JobCell({ job, song, chosen, sounding }: { job: Job; song: Song | null; chosen: boolean; sounding: boolean }) {
  const { actions } = useApp();
  const title = jobTitle(job);
  const hint = job.title ? `${job.title}\n${job.url}` : job.url;
  const remove = (
    <Button
      look="plain"
      ariaLabel={job.state === "ready" ? `Take ${title} off the row` : `Remove ${title} from the queue`}
      title={job.state === "ready" ? "Take it off the row (it stays in SONGS)" : isRunning(job) ? "Stop it and take it off the row" : "Take it off the row"}
      onClick={() => void actions.removeJob(job.id)}
      className="absolute top-1 right-0.5 h-6 w-6"
      style={{ color: "var(--st-label)" }}
    >
      <Close />
    </Button>
  );
  if (job.state === "ready") return <SongCell song={song} title={title} songId={job.songId ?? undefined} chosen={chosen} sounding={sounding} actions={remove} />;

  const name = <span className="min-w-0 truncate">{title}</span>;
  if (isRunning(job)) {
    const progress = barProgress(job);
    const stage = stagesOf(job).find((st) => st.phase === "now")?.label ?? "";
    return (
      <Cell
        title={name}
        hint={hint}
        ink="var(--foreground)"
        progress={progress}
        actions={remove}
        meta={
          job.detail ? (
            <span className="min-w-0 truncate">{job.detail.label}</span>
          ) : (
            <>
              <span>{stage}</span>
              <span className="ml-auto">{fmtProgress(progress)}</span>
            </>
          )
        }
      />
    );
  }
  if (job.state === "queued") return <Cell title={name} hint={hint} ink="var(--st-label)" actions={remove} meta={stateWord(job)} />;

  const failed = job.state === "failed";
  return (
    <Cell
      title={name}
      hint={failed && job.error ? `${hint}\n${job.error}` : hint}
      ink={failed ? "var(--foreground)" : "var(--st-label)"}
      metaInk={failed ? "var(--st-bad-ink)" : undefined}
      meta={<span className={`min-w-0 truncate pr-4 ${failed ? "font-sans text-[12px]" : ""}`}>{failed ? shortReason(job.error ?? "Failed") : "CANCELED"}</span>}
      actions={
        <>
          {remove}
          <Button look="plain" ariaLabel={`Retry ${title}`} title="Try it again" onClick={() => void actions.retryJob(job.id)} className="absolute right-0.5 bottom-1 h-6 w-6">
            <Retry />
          </Button>
        </>
      }
    />
  );
}

/** Newest first, as the list shows them. */
export const useSongsByDate = (songs: Record<string, Song>): Song[] => useMemo(() => Object.values(songs).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [songs]);
