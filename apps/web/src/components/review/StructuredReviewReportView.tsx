import { createContext, useContext, useState } from "react";
import type {
  ReviewCoverageGap,
  ReviewIssue,
  StructuredReviewFindings,
  StructuredReviewReport,
} from "@orkestrator/protocol/structured-review";
import {
  Braces,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileWarning,
  ShieldCheck,
  TestTube2,
} from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { useMessagePartExpansion } from "@/lib/chat/message-part-expansion";
import {
  REVIEW_TEST_COVERAGE_LABELS,
  type ReviewTestCoverageMode,
} from "@orkestrator/protocol/review-test-coverage";
import { structuredReviewVerdictSummary } from "@orkestrator/protocol/structured-review-summary";
import { cn } from "@/lib/utils";

// Re-exported for the callers that already reach for it here.
export { structuredReviewVerdictSummary };

/**
 * Shared so Multi Review findings and the flow graph render a P1 exactly as
 * the report does. A second hand-written copy would drift.
 */
export const reviewSeverityStyles: Record<ReviewIssue["severity"], string> = {
  P0: "border-red-500/40 bg-red-500/8 text-red-300",
  P1: "border-amber-500/40 bg-amber-500/8 text-amber-300",
  P2: "border-sky-500/35 bg-sky-500/8 text-sky-300",
};

const severityStyles = reviewSeverityStyles;

function location(file: string, line: number | null): string {
  return line ? `${file}:${line}` : file;
}

function ReviewModelPills({ models }: { models?: readonly string[] }) {
  if (!models?.length) return null;
  return models.map((model) => (
    <span
      key={model}
      role="note"
      aria-label={`Review model: ${model}`}
      title={`Reported by ${model}`}
      className="max-w-56 truncate rounded-full border border-cyan-500/25 bg-cyan-500/8 px-2 py-0.5 font-mono text-[10px] font-medium text-cyan-300/90"
    >
      {model}
    </span>
  ));
}

/**
 * Collapsed sections are genuinely unmounted rather than hidden: the report is
 * the largest thing in a transcript, and a build pipeline appends one to a
 * stage that already scrolls.
 */
function CollapsibleSectionFrame({
  title,
  icon,
  children,
  isOpen,
  setIsOpen,
}: {
  title: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
}) {
  return (
    <Collapsible
      open={isOpen}
      onOpenChange={setIsOpen}
      className="border-t border-border/40 first:border-t-0"
    >
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-2 py-2.5 text-left text-muted-foreground transition-colors hover:text-foreground">
        <ChevronRight
          className={cn("size-3.5 shrink-0 transition-transform", isOpen && "rotate-90")}
        />
        {icon}
        <h3 className="text-sm font-medium tracking-tight text-foreground">{title}</h3>
      </CollapsibleTrigger>
      <CollapsibleContent className="pb-4 pl-5.5">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function LocalCollapsibleSection(
  props: Omit<React.ComponentProps<typeof CollapsibleSectionFrame>, "isOpen" | "setIsOpen">,
) {
  const [isOpen, setIsOpen] = useState(false);
  return <CollapsibleSectionFrame {...props} isOpen={isOpen} setIsOpen={setIsOpen} />;
}

function PersistedCollapsibleSection({
  expansionKey,
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleSectionFrame>, "isOpen" | "setIsOpen"> & {
  expansionKey: string;
}) {
  const [isOpen, setIsOpen] = useMessagePartExpansion(expansionKey);
  return <CollapsibleSectionFrame {...props} isOpen={isOpen} setIsOpen={setIsOpen} />;
}

/**
 * Whether sections render collapsed. Carried in context so every section reads
 * one stable value: a wrapper component recreated per render would remount the
 * sections and throw away whatever the user had expanded.
 */
interface CollapsibleSectionsContextValue {
  collapsible: boolean;
  sectionExpansionKey?: string;
}

const CollapsibleSectionsContext = createContext<CollapsibleSectionsContextValue>({
  collapsible: false,
});

function Section({
  title,
  icon,
  children,
}: {
  title: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { collapsible, sectionExpansionKey } = useContext(CollapsibleSectionsContext);

  if (collapsible) {
    if (sectionExpansionKey) {
      return (
        <PersistedCollapsibleSection
          title={title}
          icon={icon}
          expansionKey={`${sectionExpansionKey}/${encodeURIComponent(title)}`}
        >
          {children}
        </PersistedCollapsibleSection>
      );
    }
    return (
      <LocalCollapsibleSection title={title} icon={icon}>
        {children}
      </LocalCollapsibleSection>
    );
  }

  return (
    <section className="border-t border-border/70 py-5 first:border-t-0 first:pt-0">
      <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
        {icon}
        {title}
      </h3>
      {children}
    </section>
  );
}

function EmptyLine({ children = "None." }: { children?: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

/**
 * Report sections split into two columns once the card is wide enough that a
 * single column leaves long, hard-to-scan lines. Queried against the report
 * card itself, so a narrow transcript or side pane keeps one column.
 */
const twoColumnGrid = "@5xl:grid-cols-2 @5xl:gap-x-8";

function List({
  items,
  render,
  columns = false,
}: {
  items: readonly unknown[];
  render: (value: unknown, index: number) => React.ReactNode;
  /** Flow items into two columns on a wide card. */
  columns?: boolean;
}) {
  if (items.length === 0) return <EmptyLine />;
  return (
    <ul
      className={cn(
        "grid grid-cols-1 gap-y-1.5 text-sm text-foreground/90",
        columns && twoColumnGrid,
      )}
    >
      {items.map((item, index) => (
        <li key={index} className="flex gap-2">
          <span className="mt-[0.55rem] size-1 shrink-0 rounded-full bg-muted-foreground/60" />
          <span className="min-w-0">{render(item, index)}</span>
        </li>
      ))}
    </ul>
  );
}

function IssuesSection({ issues }: { issues: readonly ReviewIssue[] }) {
  return (
    <Section
      title={`Issues · ${issues.length}`}
      icon={<CircleAlert className="size-4 text-amber-400" />}
    >
      {issues.length === 0 ? (
        <EmptyLine>No high-confidence issues were found in the reviewed scope.</EmptyLine>
      ) : (
        <ol className={cn("grid grid-cols-1 gap-3", twoColumnGrid)}>
          {issues.map((issue, index) => (
            <li
              key={`${issue.file}-${issue.line}-${issue.title}-${index}`}
              className={cn("rounded-lg border p-3.5", severityStyles[issue.severity])}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-background/35 px-1.5 py-0.5 font-mono text-xs font-semibold">
                  {issue.severity}
                </span>
                <span className="text-xs">{issue.confidence}% confidence</span>
                <span className="text-xs opacity-80">{issue.category}</span>
                <ReviewModelPills models={issue.reviewModels} />
              </div>
              <h4 className="mt-2 text-sm font-semibold text-foreground">
                {index + 1}. {issue.title}
              </h4>
              <p className="mt-1 break-all font-mono text-xs text-foreground/65">
                {location(issue.file, issue.line)}
                {issue.symbol ? ` · ${issue.symbol}` : ""}
              </p>
              <dl className="mt-3 grid grid-cols-1 gap-2 text-sm text-foreground/85">
                <div>
                  <dt className="inline font-medium text-foreground">Description: </dt>
                  <dd className="inline">{issue.description}</dd>
                </div>
                <div>
                  <dt className="inline font-medium text-foreground">Evidence: </dt>
                  <dd className="inline">{issue.evidence}</dd>
                </div>
                <div>
                  <dt className="inline font-medium text-foreground">Suggestion: </dt>
                  <dd className="inline">{issue.suggestion}</dd>
                </div>
                <div>
                  <dt className="inline font-medium text-foreground">Verification: </dt>
                  <dd className="inline">{issue.verification}</dd>
                </div>
              </dl>
              {!!issue.alternativeFixes?.length && (
                <div className="mt-3 border-t border-current/15 pt-2">
                  <p className="text-xs font-medium text-foreground">Alternative fixes</p>
                  <List items={issue.alternativeFixes} render={(value) => String(value)} />
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}

function CoverageGapsSection({ gaps }: { gaps: readonly ReviewCoverageGap[] }) {
  return (
    <Section
      title={`Test coverage gaps · ${gaps.length}`}
      icon={<FileWarning className="size-4 text-orange-400" />}
    >
      <List
        columns
        items={gaps}
        render={(value) => {
          const gap = value as ReviewCoverageGap;
          return (
            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
              <ReviewModelPills models={gap.reviewModels} />
              <span>
                <code>{gap.file}</code> — {gap.untestedBehavior}
              </span>
            </span>
          );
        }}
      />
    </Section>
  );
}

export interface StructuredReviewReportViewProps {
  report: StructuredReviewReport;
  className?: string;
  heading?: string;
  /** Render every section collapsed behind a disclosure. */
  collapsibleSections?: boolean;
  /**
   * Stable prefix for section expansion state. Transcript callers provide this
   * so virtualized unmounts do not reset subsections; standalone reports omit
   * it and keep their transient local state.
   */
  sectionExpansionKey?: string;
  /**
   * Offer the raw report JSON. Off inside a transcript, where the surrounding
   * messages are prose and a JSON dump reads as a rendering failure.
   */
  showRawJson?: boolean;
  /**
   * Draw the report's own title and verdict line. Off when the caller already
   * names the report — a transcript fold-out repeats both on its trigger, and
   * the card would otherwise open onto a duplicate of the row just clicked.
   */
  showHeading?: boolean;
  /** How strongly the review asked for tests; omit it when the caller cannot know. */
  testCoverage?: ReviewTestCoverageMode;
}

export function StructuredReviewReportView(props: StructuredReviewReportViewProps) {
  return (
    <CollapsibleSectionsContext.Provider
      value={{
        collapsible: props.collapsibleSections ?? false,
        sectionExpansionKey: props.sectionExpansionKey,
      }}
    >
      <ReportArticle {...props} />
    </CollapsibleSectionsContext.Provider>
  );
}

export interface StructuredReviewFindingsViewProps {
  findings: StructuredReviewFindings;
  className?: string;
  /** Render both sections collapsed behind a disclosure, as the report does. */
  collapsibleSections?: boolean;
  /** Stable prefix for section expansion state; see the report view. */
  sectionExpansionKey?: string;
}

/**
 * A report reduced to the findings a fix turn was asked to address.
 *
 * The build pipeline's address prompt frames only the issues and coverage gaps,
 * which no longer validate as a report. They are drawn with the report's own
 * sections so the severities, icons and colours match the report they came
 * from.
 */
export function StructuredReviewFindingsView({
  findings,
  className,
  collapsibleSections = false,
  sectionExpansionKey,
}: StructuredReviewFindingsViewProps) {
  return (
    <CollapsibleSectionsContext.Provider
      value={{ collapsible: collapsibleSections, sectionExpansionKey }}
    >
      <article
        className={cn(
          "@container rounded-xl border border-border/50 bg-card/40 p-4 shadow-sm @sm:p-5",
          className,
        )}
        aria-label="Review findings"
      >
        <IssuesSection issues={findings.issues} />
        <CoverageGapsSection gaps={findings.testCoverageGaps} />
      </article>
    </CollapsibleSectionsContext.Provider>
  );
}

function ReportArticle({
  report,
  className,
  heading = "Structured review report",
  collapsibleSections = false,
  showRawJson = true,
  showHeading = true,
  testCoverage,
}: StructuredReviewReportViewProps) {
  const [showRaw, setShowRaw] = useState(false);
  const scope = report.reviewScope;
  const changed = report.whatChanged;
  const notRun =
    report.testResults.notRun ??
    Math.max(0, report.testResults.total - report.testResults.passed - report.testResults.failed);

  return (
    <article
      className={cn(
        "@container rounded-xl border border-border/50 bg-card/40 p-4 shadow-sm @sm:p-5",
        className,
      )}
      aria-label={heading}
    >
      {(showHeading || showRawJson) && (
        <div
          className={cn(
            "flex flex-wrap items-start justify-between gap-3",
            collapsibleSections ? "mb-3" : "mb-5",
          )}
        >
          <div>
            {showRawJson && (
              <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-cyan-400/80">
                Validated JSON schema
              </p>
            )}
            {showHeading && (
              <>
                <h2
                  className={cn("text-base font-semibold text-foreground", showRawJson && "mt-1")}
                >
                  {heading}
                </h2>
                {collapsibleSections && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {structuredReviewVerdictSummary(report)}
                  </p>
                )}
                {testCoverage && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Test coverage: {REVIEW_TEST_COVERAGE_LABELS[testCoverage]}
                  </p>
                )}
              </>
            )}
          </div>
          {showRawJson && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              aria-expanded={showRaw}
              onClick={() => setShowRaw((value) => !value)}
            >
              <Braces className="size-3.5" />
              {showRaw ? "Hide raw JSON" : "Inspect raw JSON"}
              {showRaw ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
            </Button>
          )}
        </div>
      )}

      {showRawJson && showRaw && (
        <pre
          className="mb-5 max-h-96 overflow-auto rounded-lg border border-border bg-background/80 p-3 text-xs leading-relaxed text-foreground/80"
          tabIndex={0}
          aria-label="Raw structured review JSON"
        >
          {JSON.stringify(report, null, 2)}
        </pre>
      )}

      <Section title="Review scope">
        <dl className="grid gap-x-5 gap-y-2 text-sm @md:grid-cols-2">
          <div>
            <dt className="text-xs text-muted-foreground">Target branch</dt>
            <dd className="font-mono text-xs">{scope.targetBranch}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Base ref</dt>
            <dd className="break-all font-mono text-xs">{scope.baseRef}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Commit</dt>
            <dd className="text-xs">
              {scope.commit ? (
                <>
                  <span className="font-mono">{scope.commit.sha}</span> — {scope.commit.subject}
                </>
              ) : (
                "No commit created"
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Files reviewed</dt>
            <dd>{scope.filesReviewed.length}</dd>
          </div>
        </dl>
        {(scope.commandsRun.length > 0 || scope.commandsNotRun.length > 0) && (
          <div className="mt-4 rounded-lg border border-border/70 bg-background/35 p-3">
            <p className="mb-2 text-xs font-medium text-foreground">Validation commands</p>
            <List
              items={scope.commandsRun}
              render={(value) => {
                const command = value as (typeof scope.commandsRun)[number];
                return (
                  <>
                    <code className="text-xs">{command.command}</code>
                    {" — "}
                    <span className={command.result === "passed" ? "text-success" : "text-failure"}>
                      {command.result}
                    </span>
                    {command.summary ? ` (${command.summary})` : ""}
                  </>
                );
              }}
            />
            <List
              items={scope.commandsNotRun}
              render={(value) => {
                const command = value as (typeof scope.commandsNotRun)[number];
                return (
                  <>
                    <code className="text-xs">{command.command}</code> — {command.reason}
                  </>
                );
              }}
            />
          </div>
        )}
        {(scope.filesSkipped.length > 0 ||
          scope.filesLeftUncommitted.length > 0 ||
          scope.limitations.length > 0) && (
          <div className="mt-4 grid gap-3 @md:grid-cols-3">
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">Files skipped</p>
              <List
                items={scope.filesSkipped}
                render={(value) => {
                  const file = value as (typeof scope.filesSkipped)[number];
                  return (
                    <>
                      <code>{file.file}</code> — {file.reason}
                    </>
                  );
                }}
              />
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">Left uncommitted</p>
              <List
                items={scope.filesLeftUncommitted}
                render={(value) => {
                  const file = value as (typeof scope.filesLeftUncommitted)[number];
                  return (
                    <>
                      <code>{file.file}</code> — {file.reason}
                    </>
                  );
                }}
              />
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">Limitations</p>
              <List items={scope.limitations} render={(value) => String(value)} />
            </div>
          </div>
        )}
      </Section>

      <Section title="What changed">
        <div className="space-y-3 text-sm leading-relaxed text-foreground/90">
          <p>{changed.overview}</p>
          <dl className="grid gap-3 @md:grid-cols-2">
            <div className="rounded-lg border border-border/60 bg-background/30 p-3">
              <dt className="mb-1 text-xs font-medium text-muted-foreground">Before</dt>
              <dd>{changed.before}</dd>
            </div>
            <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-3">
              <dt className="mb-1 text-xs font-medium text-cyan-300/80">After</dt>
              <dd>{changed.after}</dd>
            </div>
          </dl>
          <List
            columns
            items={changed.keyCodeChanges}
            render={(value) => {
              const change = value as (typeof changed.keyCodeChanges)[number];
              return (
                <>
                  <code>{location(change.file, change.line)}</code> — {change.description}
                </>
              );
            }}
          />
          <p>
            <span className="font-medium">User impact:</span> {changed.userImpact}
          </p>
        </div>
      </Section>

      <Section title="Risk profile" icon={<ShieldCheck className="size-4 text-amber-400" />}>
        <div className="flex flex-wrap gap-2">
          <span
            className={cn(
              "rounded-full border px-2.5 py-1 text-xs font-medium capitalize",
              report.riskProfile.overallRisk === "high"
                ? "border-red-500/35 bg-red-500/8 text-red-300"
                : report.riskProfile.overallRisk === "medium"
                  ? "border-amber-500/35 bg-amber-500/8 text-amber-300"
                  : "border-success/30 bg-success/8 text-success",
            )}
          >
            {report.riskProfile.overallRisk} risk
          </span>
          {report.riskProfile.changeTypes.map((type) => (
            <span
              key={type}
              className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground"
            >
              {type}
            </span>
          ))}
          {report.riskProfile.riskAreas.map((area) => (
            <span
              key={area}
              className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground"
            >
              {area}
            </span>
          ))}
        </div>
        <p className="mt-3 text-sm text-foreground/85">{report.riskProfile.reasoning}</p>
      </Section>

      <Section title="Test results" icon={<TestTube2 className="size-4 text-violet-400" />}>
        <div className="mb-3 flex flex-wrap gap-4 text-sm">
          <span>{report.testResults.total} total</span>
          <span className="text-success">{report.testResults.passed} passed</span>
          <span
            className={report.testResults.failed > 0 ? "text-failure" : "text-muted-foreground"}
          >
            {report.testResults.failed} failed
          </span>
          <span className="text-muted-foreground">{notRun} not run</span>
        </div>
        <List
          columns
          items={report.testResults.failures}
          render={(value) => {
            const failure = value as (typeof report.testResults.failures)[number];
            return (
              <>
                <strong>{failure.testName}</strong> · <code>{failure.file}</code> —{" "}
                {failure.errorMessage}
              </>
            );
          }}
        />
      </Section>

      <Section title="Strengths" icon={<CheckCircle2 className="size-4 text-success" />}>
        <List
          columns
          items={report.strengths}
          render={(value) => {
            const strength = value as (typeof report.strengths)[number];
            return (
              <>
                {strength.description}{" "}
                <code className="text-xs text-muted-foreground">
                  {location(strength.file, strength.line)}
                </code>
              </>
            );
          }}
        />
      </Section>

      <IssuesSection issues={report.issues} />

      <CoverageGapsSection gaps={report.testCoverageGaps} />

      <Section title="Verdict">
        <div className="flex items-start gap-3">
          <span
            className={cn(
              "shrink-0 rounded-full border px-2.5 py-1 text-xs font-semibold",
              report.verdict.ready === "yes"
                ? "border-success/35 bg-success/8 text-success"
                : report.verdict.ready === "with-fixes"
                  ? "border-amber-500/35 bg-amber-500/8 text-amber-300"
                  : "border-failure/35 bg-failure/8 text-failure",
            )}
          >
            {report.verdict.ready}
          </span>
          <p className="text-sm text-foreground/90">{report.verdict.reasoning}</p>
        </div>
      </Section>

      <Section title="Summary of change">
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground/90">
          {report.summaryOfChange}
        </p>
      </Section>

      <Section title="Review summary">
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground/90">
          {report.reviewSummary}
        </p>
      </Section>
    </article>
  );
}
