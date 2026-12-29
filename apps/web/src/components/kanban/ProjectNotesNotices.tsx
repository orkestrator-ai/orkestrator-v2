import { useId, useState } from "react";
import { Info } from "lucide-react";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { cn } from "@/lib/utils";
import { NOTES_CODE_COLUMN_CLASS, NOTES_CODE_COLUMN_PADDING_CLASS } from "./project-notes-layout";
import { formatNotesSize, type NotesLength } from "./project-notes-text";

/**
 * Where the notes live and who sees them: they are easy to mistake for a
 * repository file such as AGENTS.md. One line, with the rest on request.
 */
export function ProjectNotesExplanation() {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  return (
    <div
      role="note"
      // Clipped: the button's enlarged touch area would give the notices a scrollbar.
      className="flex items-start gap-2 overflow-hidden border-b border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground sm:px-6 sm:py-2"
    >
      <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0">
        <p>
          Every agent on this project gets these notes. They are not stored in the repository.{" "}
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            onClick={() => setOpen(!open)}
            className="focus-hairline focus-hairline-outset relative rounded-sm text-foreground underline underline-offset-2 after:absolute after:-inset-x-2 after:-inset-y-3"
          >
            {open ? "Show less" : "Learn more"}
          </button>
        </p>
        {open && (
          <p id={detailsId} className="mt-1.5 max-w-prose leading-relaxed">
            The coordinator and its side agents, build pipelines, reviews, graphs, and the agents
            you or the coordinator start all get them. Orkestrator keeps them, so unlike AGENTS.md
            they are never committed. The coordinator can also change them when you ask it to.
            Connected machines that have this project share them. The last 20 versions are kept in
            History.
          </p>
        )}
      </div>
    </div>
  );
}

/** Whether every agent gets the notes whole. A notice, never a reason not to save. */
export function ProjectNotesLengthNotice({ length }: { length: NotesLength | null }) {
  const limit = formatNotesSize(PROJECT_NOTES_LIMITS.maxPromptBytes);
  const over = length !== null && length.over > 0;
  return (
    <>
      {/* Read out when it starts to apply, not at every key that changes the figure. */}
      <span role="status" className="sr-only">
        {over
          ? "These notes are longer than coordinators and agent tabs are sent in full."
          : length
            ? "These notes are close to the length agents are sent in full."
            : ""}
      </span>
      {length && (
        <div
          data-testid="project-notes-length"
          className={cn(
            "border-b border-border px-4 py-2 sm:px-6",
            over ? "bg-muted/40 text-sm" : "text-xs text-muted-foreground",
          )}
        >
          {over ? (
            <>
              These notes are{" "}
              <strong className="font-semibold">{formatNotesSize(length.over)} too long</strong> to
              reach every agent in full. Coordinators and agent tabs get the first {limit} and have
              to read the rest themselves. Build pipelines, reviews and graphs get all of it.
            </>
          ) : (
            <>
              {formatNotesSize(length.bytes)} of the {limit} that every agent gets in full.
            </>
          )}
        </div>
      )}
    </>
  );
}

/**
 * What to write, below the empty editor's first line. It lies over the editor and
 * takes no pointer, so a click lands in the text and typing moves nothing.
 */
export function ProjectNotesEmptyHint({ id }: { id: string }) {
  return (
    <div
      className={cn(
        // The editor's font and padding, so the two columns line up.
        "pointer-events-none absolute inset-x-0 top-14 bottom-0 overflow-hidden font-mono text-sm",
        NOTES_CODE_COLUMN_PADDING_CLASS,
      )}
    >
      <div
        id={id}
        className={cn(
          "space-y-2 font-sans leading-relaxed text-muted-foreground",
          NOTES_CODE_COLUMN_CLASS,
        )}
      >
        <p>
          Notes are good for what every agent should know before it starts on this project. For
          example:
        </p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Run the unit tests before you push.</li>
          <li>Ask me before you add a dependency.</li>
          <li>The payment code is fragile, so keep changes there small.</li>
        </ul>
      </div>
    </div>
  );
}
