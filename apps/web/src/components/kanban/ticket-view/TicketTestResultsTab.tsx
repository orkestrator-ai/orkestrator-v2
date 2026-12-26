import { ChevronRight } from "lucide-react";
import type {
  KeptTestCommand,
  KeptTestResults,
  KeptTestRun,
} from "@orkestrator/protocol/kept-test-results";
import { testDurationText } from "@orkestrator/protocol/test-results";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { KeptTests } from "./use-kept-test-results";

const KIND_LABEL: Record<KeptTestResults["kind"], string> = {
  build: "Build",
  "multi-review": "Multi Review",
};

const STATUS_TONE: Record<string, string> = {
  passed: "text-success",
  failed: "text-failure",
  incomplete: "text-failure",
};

/**
 * What the tests of this ticket's deleted builds and Multi Reviews gave: the
 * counts, durations and exit codes, and the end of each command's output.
 * Loaded on demand; see `docs/architecture/work-history.md`, "Kept test output".
 */
export default function TicketTestResultsTab({ tests }: { tests: KeptTests }) {
  const { kept, loadEarlier, loadingEarlier, earlierFailed } = tests;
  return (
    <div
      data-testid="ticket-test-results-tab"
      className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-4 text-xs leading-relaxed sm:px-6"
    >
      <p className="text-muted-foreground">
        The environment is deleted. Its test results are kept for {kept.retentionDays} days, with
        the end of each command's output: results and errors only, without what looks like a secret.
        Lines left out show as “…”.
      </p>
      {kept.results.map((work) => (
        <KeptWork key={`${work.kind}:${work.id}`} work={work} />
      ))}
      {kept.nextBefore ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingEarlier}
            onClick={loadEarlier}
          >
            {loadingEarlier ? "Loading…" : "Load earlier results"}
          </Button>
          {earlierFailed ? (
            <p role="alert" className="text-failure">
              The earlier results could not be loaded.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function KeptWork({ work }: { work: KeptTestResults }) {
  const title = `${KIND_LABEL[work.kind]} in ${work.environmentName}`;
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <header>
        <h3 className="text-muted-foreground">
          {title}
          {work.endedAt ? ` · ended ${new Date(work.endedAt).toLocaleString()}` : ""}
        </h3>
        {work.headline ? (
          <p
            className={cn(
              "mt-1 text-sm font-semibold break-words tabular-nums",
              work.ranNone && "text-muted-foreground",
            )}
          >
            {work.headline}
          </p>
        ) : null}
        {work.facts.length > 0 ? (
          <p className="text-muted-foreground">{work.facts.join(" ")}</p>
        ) : null}
        {work.reason ? <p className="break-words">Why: {work.reason}</p> : null}
      </header>
      {work.runs.toReversed().map((run, index) => (
        <KeptRun key={run.id} run={run} newest={index === 0} />
      ))}
    </section>
  );
}

function KeptRun({ run, newest }: { run: KeptTestRun; newest: boolean }) {
  const label = `${newest ? "Last run" : "Earlier run"}, ${new Date(run.startedAt).toLocaleString()}`;
  return (
    <section aria-label={label}>
      <h4 className="font-semibold">{label}</h4>
      <ul className="mt-1 divide-y divide-divider rounded-md border border-border">
        {run.commands.map((command) => (
          <li key={command.id}>
            <KeptCommand command={command} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function KeptCommand({ command }: { command: KeptTestCommand }) {
  const facts = [
    command.check ? "" : command.tests,
    command.exitCode === null ? "No exit code" : `Exit code ${command.exitCode}`,
    testDurationText(command.durationMs),
  ].filter(Boolean);
  return (
    <details className="group">
      <summary className="focus-hairline flex cursor-pointer list-none items-start gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
        <span className="min-w-0 flex-1">
          <code className="break-all">{command.command}</code>
          <span className="block text-muted-foreground tabular-nums">{facts.join(" · ")}</span>
        </span>
        <span
          className={cn(
            "shrink-0 font-medium",
            (command.ranNone ? undefined : STATUS_TONE[command.status]) ?? "text-muted-foreground",
          )}
        >
          {command.ranNone ? "ran no tests" : command.status}
        </span>
      </summary>
      <div className="px-3 pb-3">
        <KeptOutput output={command.output} />
      </div>
    </details>
  );
}

function KeptOutput({ output }: { output: KeptTestCommand["output"] }) {
  if (!output || output.missing) {
    return (
      <p className="text-muted-foreground">
        {output?.missing === "limit"
          ? "Its output was left out: newer runs used the room there is."
          : "Its output could not be read before the environment was deleted."}
      </p>
    );
  }
  const streams = [
    { name: "Output", text: output.stdout },
    { name: "Error output", text: output.stderr },
  ].filter((stream) => stream.text);
  if (streams.length === 0) return <p className="text-muted-foreground">It printed nothing.</p>;
  return (
    <div className="flex flex-col gap-2">
      {streams.map((stream) => (
        <div key={stream.name}>
          <p className="text-muted-foreground">
            {stream.name}
            {output.cut ? ", the end of it" : ""}
          </p>
          <pre
            tabIndex={0}
            aria-label={stream.name}
            className="focus-hairline mt-1 max-h-80 overflow-auto rounded border border-border bg-muted/20 p-2 font-mono text-[11px] break-words whitespace-pre-wrap"
          >
            {stream.text}
          </pre>
        </div>
      ))}
    </div>
  );
}
