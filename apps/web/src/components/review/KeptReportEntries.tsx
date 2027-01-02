/**
 * Failed checks and limitations a stage listed in a report Orkestrator refused
 * and then left out of the one it accepted. Information for the user: nothing
 * waits on it.
 */
export function KeptReportEntries({ entries }: { entries: readonly string[] }) {
  if (entries.length === 0) return null;
  return (
    <section
      aria-label="Left out of the accepted report"
      data-testid="kept-report-entries"
      className="text-xs leading-relaxed"
    >
      <p className="font-medium text-foreground">Left out of the accepted report</p>
      <p className="text-muted-foreground">
        An earlier version of this report listed {entries.length === 1 ? "this" : "these"}. The
        accepted one does not say what became of {entries.length === 1 ? "it" : "them"}.
      </p>
      <ul className="mt-1 list-disc space-y-1 pl-4 text-foreground">
        {entries.map((entry, index) => (
          <li key={index} className="break-words">
            {entry}
          </li>
        ))}
      </ul>
    </section>
  );
}
