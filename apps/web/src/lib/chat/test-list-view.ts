/**
 * What the transcript shows of an `orkestrator-test-list` block: the list an
 * agent hands over at the end of a reply (`docs/architecture/test-step.md`).
 *
 * `TestListBlock` renders these entries and find indexes them, each entry's
 * text followed by one `\n`, so the page and the find projection agree.
 */
import type { SubmittedTestList } from "@orkestrator/protocol/change-tests";
import { readTestListBlock, TEST_LIST_BLOCK_EXCERPT } from "@orkestrator/protocol/test-list-block";

export interface TestListEntry {
  text: string;
  /** Why it is on the list. */
  note?: string;
  /** A path or command rather than a sentence. */
  code?: true;
}

export interface TestListSection {
  title: string;
  entries: readonly TestListEntry[];
}

export type TestListView =
  | {
      status: "read";
      /** What the list holds, for the closed line. */
      summary: string;
      /** Why it names no tests, when it says so. */
      noTestsReason: string | null;
      sections: readonly TestListSection[];
    }
  | { status: "unreadable"; problem: string; source: string };

const count = (value: number, noun: string) =>
  `${value === 0 ? "no" : value} ${noun}${value === 1 ? "" : "s"}`;

function summaryOf(list: SubmittedTestList): string {
  const checks = count(list.checks.length, "check");
  if (list.tests.length > 0) return `${count(list.tests.length, "test")}, ${checks}`;
  return `${list.noTestsReason ? "no tests needed" : "no tests, no reason given"}, ${checks}`;
}

function sectionsOf(list: SubmittedTestList): TestListSection[] {
  const suite: TestListEntry[] = [];
  // The command alone is only recorded: the list asks for the suite with a request.
  if (list.fullSuiteRequest) {
    suite.push(
      list.fullSuiteCommand
        ? { text: list.fullSuiteCommand, note: list.fullSuiteRequest, code: true }
        : { text: list.fullSuiteRequest },
    );
  }
  const sections: TestListSection[] = [
    {
      title: "Why no tests are needed",
      entries: list.tests.length === 0 && list.noTestsReason ? [{ text: list.noTestsReason }] : [],
    },
    {
      title: "Tests",
      entries: list.tests.map((entry) => ({
        text: entry.target,
        ...(entry.reason ? { note: entry.reason } : {}),
        code: true,
      })),
    },
    { title: "Checks", entries: list.checks.map((text) => ({ text, code: true })) },
    { title: "Full test suite", entries: suite },
    { title: "Not covered", entries: list.notCovered.map((text) => ({ text })) },
  ];
  return sections.filter((section) => section.entries.length > 0);
}

/** Reads a block. Untrusted text: anything but a complete, valid list is `unreadable`. */
export function readTestListView(source: string, closed: boolean): TestListView {
  const unreadable = (problem: string): TestListView => ({
    status: "unreadable",
    problem,
    source: source.replace(/\r\n?/g, "\n"),
  });
  if (!closed) return unreadable("It ends before the list is complete.");
  try {
    const list = readTestListBlock(source);
    return {
      status: "read",
      summary: summaryOf(list),
      noTestsReason: list.tests.length === 0 ? list.noTestsReason : null,
      sections: sectionsOf(list),
    };
  } catch (error) {
    // A syntax error's message quotes the source; the reader's own names a field.
    return unreadable(
      error instanceof SyntaxError || !(error instanceof Error)
        ? "It is not valid JSON."
        : `${error.message}.`,
    );
  }
}

/** The searchable text of an opened block, exactly as `TestListBlock` renders it. */
export function testListViewSearchText(view: TestListView): string {
  if (view.status === "unreadable") return view.source;
  return view.sections
    .flatMap((section) => section.entries)
    .map((entry) => `${entry.text}\n${entry.note ? `${entry.note}\n` : ""}`)
    .join("");
}

/** A block's content as plain text for an excerpt, never its JSON. */
export function testListPlainText(source: string | undefined): string {
  if (source === undefined) return TEST_LIST_BLOCK_EXCERPT;
  const view = readTestListView(source, true);
  return view.status === "read" ? testListViewSearchText(view) : TEST_LIST_BLOCK_EXCERPT;
}
