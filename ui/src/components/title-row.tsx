import { fmtDuration } from "../domain/format";
import { findingOf, type Finding } from "../domain/finding";
import { currentRender, songOf } from "../state/derive";
import { useAppState } from "../state/use-app";

const TONE: Record<Finding["tone"], string> = { ok: "var(--st-ok-ink)", info: "var(--st-soft)", warn: "var(--st-bad-ink)", bad: "var(--st-bad-ink)" };
/** The finding sits on a chip of its tone, as the key's confidence does. */
const CHIP: Record<Finding["tone"], string> = { ok: "var(--st-ok-chip)", info: "#26262b", warn: "var(--st-bad-chip)", bad: "var(--st-bad-chip)" };

/** The song on screen: its title, its facts and the one finding about its sync. What it plays at is the sync bar's (its teal targets). */
export function TitleRow() {
  const s = useAppState();
  const song = songOf(s);
  const render = currentRender(s);
  const finding = song
    ? findingOf({
        song,
        check: render?.gridCheck ?? null,
        renderFailed: s.render.status === "failed" ? s.render.error.message : null,
        rendering: s.render.status === "waiting" || s.render.status === "rendering",
        tempoTarget: s.options.tempoTarget,
      })
    : null;
  const facts = song ? `${/music\.youtube/i.test(song.url) ? "YOUTUBE MUSIC" : "YOUTUBE"} · ${fmtDuration(song.durationSec)} · ${song.analysis.bars} BARS · SPLIT IN ${Math.round(song.splitSec)} s` : "PASTE A LINK ON THE LEFT, OR PICK A READY SONG";
  return (
    <div data-title-row className="flex h-11 flex-none items-center">
      <div className="min-w-0">
        <h2 className={`m-0 truncate text-[20px] leading-[24px] font-semibold tracking-[-0.01em] ${song ? "" : "text-[var(--st-label)]"}`} title={song?.title}>
          {song?.title ?? "No song yet"}
        </h2>
        <div className="mt-0.5 flex min-w-0 items-center gap-2.5 whitespace-nowrap">
          <span className="shrink-0 font-mono text-[11px] tracking-[0.06em] text-[var(--st-dim)]">{facts}</span>
          {finding && (
            <span data-finding={finding.tone} className="flex h-[18px] min-w-0 items-center gap-1.5 rounded-[var(--stp-radius-sm)] px-1.5 text-[12px] font-medium" style={{ color: TONE[finding.tone], background: CHIP[finding.tone] }} title={finding.text}>
              <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 self-center rounded-full" style={{ background: "currentColor" }} />
              <span className="min-w-0 truncate">{finding.text}</span>
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
