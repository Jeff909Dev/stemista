import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { fmtBpm, fmtDuration } from "../domain/format";
import { keyLabel } from "../domain/keys";
import { jobTitle, shortReason, stateWord } from "../domain/queue";
import { matches } from "../domain/song-search";
import { valueOf } from "../state/model";
import { useApp, useAppState } from "../state/use-app";
import { Button } from "./controls/controls";
import { Close, Retry, Search, Sounding } from "./icons";
import { Popover } from "./overlay/popover";
import { useSongsByDate } from "./songs-row";

const ROW = "grid h-8 w-full grid-cols-[minmax(0,1fr)_60px_60px_48px] items-center gap-2 px-3 text-left";

/**
 * Every song on this computer, newest first, over what is still on its way: a song taken off the row is
 * one click away here. Typing narrows it by title, key or tempo; Enter puts the first one on screen.
 */
export function SongList({ anchor, onClose }: { anchor: RefObject<HTMLElement | null>; onClose: () => void }) {
  const s = useAppState();
  const { actions } = useApp();
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const raf = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
  }, []);
  const songs = useSongsByDate(s.songs).filter((song) => matches(query, song));
  const waiting = query.trim() ? [] : (valueOf(s.jobs) ?? []).filter((j) => j.state !== "ready");
  const playing = s.plugin?.player && s.plugin.player.status !== "stopped" ? s.plugin.player.songId : null;
  const pick = (id: string) => {
    actions.selectSong(id);
    onClose();
    anchor.current?.focus({ preventScroll: true });
  };
  /** Up and down walk the songs from the field and back to it. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>("[data-song]") ?? [])];
    if (!rows.length) return;
    e.preventDefault();
    const next = rows.indexOf(document.activeElement as HTMLButtonElement) + (e.key === "ArrowDown" ? 1 : -1);
    if (next < 0) field.current?.focus();
    else rows[Math.min(rows.length - 1, next)]?.focus();
  };
  return (
    <Popover anchorRef={anchor} onClose={onClose} role="dialog" ariaLabel="Songs" className="w-[560px]">
      <div onKeyDown={onKeyDown} className="flex max-h-[480px] flex-col">
        <label className="flex h-9 flex-none items-center gap-2 border-b border-[var(--border)] px-3 text-[var(--st-label)]">
          <Search />
          <input
            ref={field}
            type="text"
            value={query}
            autoComplete="off"
            spellCheck={false}
            aria-label="Search the songs"
            placeholder="Title, key or tempo"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              // The focus goes back to SONGS on the way down of this key: without this the same key presses it.
              e.preventDefault();
              if (songs[0]) pick(songs[0].id);
            }}
            className="h-full min-w-0 flex-1 border-0 bg-transparent text-[13px] font-medium text-[var(--foreground)] outline-none select-text"
          />
        </label>
        <div ref={list} className="min-h-0 overflow-y-auto py-1">
          {waiting.map((job) => (
            <div key={job.id} className="flex h-8 items-center gap-2 pr-1.5 pl-3 text-[13px] text-[var(--st-soft)]" title={job.error ?? job.url}>
              <span className="min-w-0 flex-1 truncate">{jobTitle(job)}</span>
              {job.state === "failed" && job.error ? (
                <span className="max-w-[270px] truncate text-[12px] text-[var(--st-bad-ink)]">{shortReason(job.error)}</span>
              ) : (
                <span className="font-mono text-[11px] text-[var(--st-label)]">{stateWord(job)}</span>
              )}
              {job.state !== "failed" && job.state !== "canceled" ? (
                <span className="w-6 flex-none" />
              ) : (
                <Button look="plain" ariaLabel={`Retry ${jobTitle(job)}, from the list`} title="Try it again" onClick={() => void actions.retryJob(job.id)} className="h-6 w-6">
                  <Retry />
                </Button>
              )}
              <Button look="plain" ariaLabel={`Remove ${jobTitle(job)}, from the list`} title="Remove it" onClick={() => void actions.removeJob(job.id)} className="h-6 w-6" style={{ color: "var(--st-label)" }}>
                <Close />
              </Button>
            </div>
          ))}
          {songs.map((song) => {
            const chosen = song.id === s.options.songId;
            return (
              <button
                key={song.id}
                type="button"
                data-song={song.id}
                aria-current={chosen || undefined}
                title={song.title}
                onClick={() => pick(song.id)}
                className={`${ROW} st-press border-0 outline-none focus-visible:bg-[var(--surface-hover)]`}
                style={{ background: chosen ? "var(--on)" : "transparent", color: chosen ? "#ffffff" : "var(--foreground)" }}
              >
                <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold">
                  {playing === song.id && <Sounding />}
                  <span className="min-w-0 truncate">{song.title}</span>
                </span>
                <span className="text-right font-mono text-[11px] tabular-nums text-[var(--st-soft)]">{fmtBpm(song.analysis.bpm)}</span>
                <span className="font-mono text-[11px] text-[var(--st-soft)]">{keyLabel(song.analysis.key.key)}</span>
                <span className="text-right font-mono text-[11px] tabular-nums text-[var(--st-label)]">{fmtDuration(song.durationSec)}</span>
              </button>
            );
          })}
          {!songs.length && query.trim() && <p className="m-0 px-3 py-2 text-[12px] text-[var(--st-label)]">No song matches “{query.trim()}”.</p>}
        </div>
      </div>
    </Popover>
  );
}
