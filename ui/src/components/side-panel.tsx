import { useRef, useState, type ClipboardEvent } from "react";
import { homePath } from "../domain/format";
import { defaultStemsFolder, fileManager } from "../lib/platform";
import { foldPaste, isDone } from "../domain/queue";
import { songOf } from "../state/derive";
import { valueOf } from "../state/model";
import { useApp, useAppState } from "../state/use-app";
import { Button, ChipButton, Panel, PanelTitle } from "./controls/controls";
import { Plus } from "./icons";
import { JobRow } from "./queue-panel";

/**
 * Where songs come from, top to bottom: the LINKS field (one or many YouTube links; Enter or + adds
 * them), the queue of jobs, and the folder the song on screen sits in.
 */
export function SidePanel() {
  const s = useAppState();
  const { actions } = useApp();
  const jobs = valueOf(s.jobs) ?? [];
  const song = songOf(s);
  const settings = valueOf(s.settings);
  const folder = song?.folder ?? settings?.stemsFolder ?? null;
  return (
    // The column's full height: the queue grows into it (and scrolls when long), the folder sits at the bottom.
    <Panel ariaLabel="Queue" className="min-h-0 gap-3">
      <LinksField />
      <div className="flex items-center justify-between">
        <PanelTitle>
          QUEUE <span className="text-[var(--st-label)]">· {jobs.length}</span>
        </PanelTitle>
        <ChipButton tone="soft" disabled={!jobs.some(isDone)} onClick={() => void actions.clearDone()} ariaLabel="Clear the ready and canceled rows" title="Remove the ready and canceled rows (the songs stay)">
          CLEAR DONE
        </ChipButton>
      </div>
      <ul aria-label="Jobs" className="m-0 -mr-1.5 flex min-h-0 flex-1 list-none flex-col gap-2 overflow-y-auto p-0 pr-1.5">
        {s.jobs.status === "pending" && <li className="text-[12px] text-[var(--st-label)]">Asking the engine…</li>}
        {s.jobs.status === "failed" && !jobs.length && (
          <li role="alert" className="text-[12px] leading-[1.5] text-[var(--st-bad)]">
            The engine does not answer: {s.jobs.error.message}
            {s.jobs.error.fix ? ` ${s.jobs.error.fix}` : ""}
          </li>
        )}
        {s.jobs.status === "ok" && !jobs.length && <li className="text-[12px] leading-[1.5] text-[var(--st-label)]">Each link becomes a row here, then a song with its stems.</li>}
        {jobs.map((job) => (
          <li key={job.id} className="shrink-0">
            <JobRow job={job} song={job.songId ? (s.songs[job.songId] ?? null) : null} selected={!!job.songId && job.songId === s.options.songId} />
          </li>
        ))}
      </ul>
      <div className="flex h-7 flex-none items-center gap-2 border-t border-[var(--border)] pt-3" style={{ boxSizing: "content-box" }} title={song ? `${song.title}'s stems and renders` : "Where new songs go"}>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--st-soft)]">{folder ? homePath(folder) : defaultStemsFolder()}</span>
        <ChipButton disabled={!folder} onClick={() => folder && actions.reveal(folder)} ariaLabel={song ? `Show ${song.title}'s folder in ${fileManager()}` : `Show the stems folder in ${fileManager()}`}>
          REVEAL
        </ChipButton>
      </div>
    </Panel>
  );
}

/** One or many links, separated by spaces or new lines: a list pasted from elsewhere keeps its links apart. */
function LinksField() {
  const { actions } = useApp();
  const { links } = useAppState();
  const [text, setText] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const empty = !text.trim();

  /** With nothing typed, + puts the cursor in the field. */
  const submit = async () => {
    if (empty) return field.current?.focus();
    if (await actions.addLinks(text)) setText("");
  };

  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    if (!/\s/.test(pasted.trim())) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const before = text.slice(0, start);
    const insert = `${before && !before.endsWith(" ") ? " " : ""}${foldPaste(pasted)} `;
    setText(before + insert + text.slice(end).trimStart());
    actions.clearLinksError();
    requestAnimationFrame(() => el.setSelectionRange(before.length + insert.length, before.length + insert.length));
  };

  return (
    <div className="flex flex-none flex-col gap-1.5">
      <div
        className="flex h-9 items-center gap-1 rounded-[var(--stp-radius-sm)] pr-1 pl-2.5"
        style={{ background: "var(--display)", boxShadow: links.error ? "inset 0 0 0 1px var(--st-bad), inset 0 2px 2px rgba(0,0,0,.8)" : "var(--stp-relief-down)" }}
      >
        <input
          ref={field}
          id="yt-links"
          type="text"
          value={text}
          autoComplete="off"
          spellCheck={false}
          aria-label="LINKS"
          aria-describedby={links.error ? "links-error" : undefined}
          aria-invalid={links.error ? true : undefined}
          placeholder="Paste YouTube links"
          title="One or many YouTube links, separated by spaces or new lines; Enter adds them"
          onChange={(e) => {
            setText(e.target.value);
            if (links.error) actions.clearLinksError();
          }}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void submit();
            }
          }}
          className="h-full min-w-0 flex-1 border-0 bg-transparent text-[13px] text-[var(--foreground)] outline-none select-text"
        />
        <Button onClick={() => void submit()} disabled={links.adding} ariaLabel="Add the links to the queue" title="Add the links to the queue (Enter)" className="h-7 w-7">
          <Plus color={links.adding ? "var(--dfx-disabled)" : "var(--foreground)"} />
        </Button>
      </div>
      {links.error && (
        <span id="links-error" role="alert" className="line-clamp-3 text-[11px] leading-[1.35] text-[var(--st-bad)]">
          {links.error.message}
          {links.error.fix ? ` ${links.error.fix}` : ""}
        </span>
      )}
    </div>
  );
}
