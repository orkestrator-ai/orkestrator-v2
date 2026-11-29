import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { mockWriteText } from "../../../../../tests/mocks/clipboard";
import { PipelineErrorNotice } from "./PipelineErrorNotice";
import { PIPELINE_ERROR_SUMMARY_MAX_LENGTH, pipelineErrorSummary } from "./pipeline-error-summary";

const LONG_ERROR =
  "Verification failed after 3 iterations: ac-4 fails. The committed change (HEAD 124ef06) " +
  "requires ADMIN_USER_IDS to list the account ID in lib/admin.ts:31, so with that variable " +
  "unset the eligible email is not an admin. The ticket specifies a hardcoded address plus an " +
  "environment list of emails, with no ID gate. Recorded failures, none blocking: the six " +
  "alias concurrency cases failed at the validated commit, and the nine WebKit cases are " +
  "undetermined because libicudata.so.74 is missing.";

afterEach(cleanup);

describe("pipelineErrorSummary", () => {
  test("keeps a short error whole", () => {
    expect(pipelineErrorSummary("Verification crashed")).toEqual({
      summary: "Verification crashed",
      truncated: false,
    });
  });

  test("cuts a long run of text to its first sentence", () => {
    expect(pipelineErrorSummary(LONG_ERROR)).toEqual({
      summary: "Verification failed after 3 iterations: ac-4 fails.",
      truncated: true,
    });
  });

  test("uses the first line of a multi-line error", () => {
    expect(pipelineErrorSummary("\nBuild failed\n- step one\n- step two")).toEqual({
      summary: "Build failed",
      truncated: true,
    });
  });

  test("cuts an over-long first sentence at a word boundary", () => {
    const sentence = `Setup failed ${"because the workspace could not be prepared ".repeat(8)}`;
    const { summary, truncated } = pipelineErrorSummary(sentence);
    expect(truncated).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(PIPELINE_ERROR_SUMMARY_MAX_LENGTH);
    expect(summary.endsWith("…")).toBe(true);
    expect(sentence.startsWith(summary.slice(0, -1))).toBe(true);
    // A whole word ends the cut, never part of one.
    expect(sentence.charAt(summary.length - 1)).toBe(" ");
  });

  test("keeps surrogate pairs whole at the hard cut", () => {
    const limit = PIPELINE_ERROR_SUMMARY_MAX_LENGTH;
    const crossesLimit = "x".repeat(limit - 2);
    const fitsAtLimit = "x".repeat(limit - 3);
    expect(pipelineErrorSummary(`${crossesLimit}😀 tail`)).toEqual({
      summary: `${crossesLimit}…`,
      truncated: true,
    });
    expect(pipelineErrorSummary(`${fitsAtLimit}😀 tail`)).toEqual({
      summary: `${fitsAtLimit}😀…`,
      truncated: true,
    });
  });
});

describe("PipelineErrorNotice", () => {
  beforeEach(() => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => undefined);
  });

  test("shows a short error in full with no details button", () => {
    render(<PipelineErrorNotice error="Verification crashed" />);
    expect(screen.getByTestId("build-pipeline-error-summary").textContent).toBe(
      "Verification crashed",
    );
    expect(screen.queryByRole("button", { name: "View full error" }) === null).toBe(true);
  });

  test("shows one sentence and opens the whole error, formatted, in a dialog", async () => {
    render(
      <PipelineErrorNotice
        error={LONG_ERROR}
        title="Pipeline failed"
        taskTitle="Add per-user usage quotas"
      />,
    );
    expect(screen.getByTestId("build-pipeline-error-summary").textContent).toBe(
      "Verification failed after 3 iterations: ac-4 fails.",
    );
    expect(screen.queryByText(/ADMIN_USER_IDS/) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "View full error" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Pipeline failed")).toBeTruthy();
    expect(within(dialog).getByText("Add per-user usage quotas")).toBeTruthy();
    const body = within(dialog).getByTestId("build-pipeline-error-full");
    // A single long run is split into paragraphs rather than one wall of text.
    expect(body.querySelectorAll("p").length).toBeGreaterThan(1);
    expect(body.textContent?.replace(/\s+/g, " ")).toContain("libicudata.so.74 is missing.");

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy error" }));
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(LONG_ERROR));

    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });

  test("keeps the error's own line breaks and lists in the dialog", async () => {
    const error = [
      "Build failed: two checks did not pass.",
      "",
      "- web typecheck",
      "  Exit code: 1",
      "    Cannot find module",
      "- root tests",
      "",
      "Rerun them after fixing the imports.",
    ].join("\n");
    render(<PipelineErrorNotice error={error} />);
    expect(screen.getByTestId("build-pipeline-error-summary").textContent).toBe(
      "Build failed: two checks did not pass.",
    );
    fireEvent.click(screen.getByRole("button", { name: "View full error" }));
    const body = within(await screen.findByRole("dialog")).getByTestId("build-pipeline-error-full");
    expect(Array.from(body.querySelectorAll("li"), (item) => item.textContent)).toEqual([
      "web typecheck\n  Exit code: 1\n    Cannot find module",
      "root tests",
    ]);
    expect(Array.from(body.querySelectorAll("p"), (p) => p.textContent)).toEqual([
      "Build failed: two checks did not pass.",
      "Rerun them after fixing the imports.",
    ]);
  });
});
