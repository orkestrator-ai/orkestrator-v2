import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { useAsyncUtilHangWatchdog } from "@/test/async-util-hang-watchdog";
import { renderInAppCommandScope as render } from "@/test/render-in-node-scope";
import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
// @ts-expect-error Monaco internal module has no declaration file
import { errorHandler } from "monaco-editor/base/common/errors.js";
import { FileSyncDiffPreview } from "@/components/files-panel/file-sync/FileSyncDiffPreview";
import { FileConflictDiff } from "./FileConflictDiff";

// Real Monaco, which runs under happy-dom without its web workers: it compares
// on the main thread instead. Its errors go to the handler below; outside a
// test it throws them from a timer. A comparison that fails because its texts
// are gone rejects with no handler, which Bun itself reports as a failure.
const errors: string[] = [];
const report = (error: unknown) => {
  errors.push(error instanceof Error ? error.message : String(error));
};
const previousHandler = errorHandler.unexpectedErrorHandler;

// happy-dom has no canvas, which Monaco draws its rulers and borders on.
const canvas = HTMLCanvasElement.prototype;
const previousGetContext = canvas.getContext;
const blankContext = new Proxy(
  {},
  {
    get: (_target, name) => (name === "measureText" ? () => ({ width: 8 }) : () => undefined),
    set: () => true,
  },
);

useAsyncUtilHangWatchdog();

beforeAll(() => {
  canvas.getContext = (() => blankContext) as unknown as typeof canvas.getContext;
  loader.config({ monaco });
  errorHandler.unexpectedErrorHandler = report;
});

beforeEach(() => {
  errors.length = 0;
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  errorHandler.unexpectedErrorHandler = previousHandler;
  canvas.getContext = previousGetContext;
});

const held = () => ({
  texts: monaco.editor.getModels().length,
  comparisons: monaco.editor.getDiffEditors().length,
});

const texts = () => monaco.editor.getModels().map((model) => model.getValue());

async function opened() {
  await waitFor(() => expect(held()).toEqual({ texts: 2, comparisons: 1 }));
  return monaco.editor.getDiffEditors()[0]!;
}

/** Until the open comparison has its differences. */
async function compared() {
  const view = await opened();
  await waitFor(() => expect(view.getLineChanges()).not.toBeNull());
  return view;
}

/** A comparison that outlives the closed ones, so their late errors have arrived. */
async function letLateErrorsArrive() {
  const { unmount } = render(preview("late\n", "later\n"));
  await compared();
  unmount();
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

const preview = (target: string, source: string) => (
  <FileSyncDiffPreview
    targetLabel="Build box (now)"
    sourceLabel="Desk (this file)"
    target={target}
    source={source}
  />
);

const conflict = (
  disk: string,
  mine: string,
  onChange: (value: string) => void = () => undefined,
) => (
  <FileConflictDiff
    language="plaintext"
    disk={disk}
    mine={mine}
    onChange={onChange}
    onSave={() => undefined}
  />
);

describe("closing a text comparison", () => {
  for (const [name, open] of [
    ["a file sync preview", preview],
    ["a save conflict", conflict],
  ] as const) {
    test(`${name} closes without an error once compared`, async () => {
      const { unmount } = render(open("one\n", "two\n"));
      await compared();
      unmount();
      await letLateErrorsArrive();
      expect(errors).toEqual([]);
      expect(held()).toEqual({ texts: 0, comparisons: 0 });
    });

    test(`${name} closes without an error while it is still comparing`, async () => {
      let atClose: unknown = "not closed";
      const created = monaco.editor.onDidCreateDiffEditor((view) => {
        created.dispose();
        // Right after the code that creates the view has handed it the texts.
        queueMicrotask(() => {
          atClose = { texts: view.getModel() !== null, differences: view.getLineChanges() };
          unmount();
        });
      });
      const { unmount } = render(open("one\n", "two\n"));
      await waitFor(() => expect(atClose).toEqual({ texts: true, differences: null }));
      await letLateErrorsArrive();
      expect(errors).toEqual([]);
      expect(held()).toEqual({ texts: 0, comparisons: 0 });
    });
  }

  test("switching between comparisons many times logs nothing and keeps no text", async () => {
    for (let round = 0; round < 15; round += 1) {
      const { rerender, unmount } = render(<div key="a">{preview(`a${round}`, "x")}</div>);
      await opened();
      // The next comparison mounts in the commit that closes this one.
      rerender(<div key="b">{conflict(`b${round}`, "y")}</div>);
      await waitFor(() => expect(texts().sort()).toEqual([`b${round}`, "y"]));
      unmount();
    }
    // Closed before Monaco was handed over: nothing opens afterwards.
    render(preview("never", "opened")).unmount();
    await letLateErrorsArrive();
    expect(errors).toEqual([]);
    expect(held()).toEqual({ texts: 0, comparisons: 0 });
  });

  test("two comparisons of one file keep their own texts", async () => {
    const first = render(preview("first\n", "same\n"));
    const second = render(preview("second\n", "same\n"));
    await waitFor(() => expect(held()).toEqual({ texts: 4, comparisons: 2 }));
    first.unmount();
    expect(texts().sort()).toEqual(["same\n", "second\n"]);
    second.unmount();
    await letLateErrorsArrive();
    expect(errors).toEqual([]);
    expect(held()).toEqual({ texts: 0, comparisons: 0 });
  });
});

describe("an open text comparison", () => {
  test("follows new texts without reopening", async () => {
    const { rerender } = render(preview("one\n", "two\n"));
    const view = await compared();
    rerender(preview("three\n", "four\n"));
    expect(view.getModel()?.original.getValue()).toBe("three\n");
    expect(view.getModel()?.modified.getValue()).toBe("four\n");
    expect(held()).toEqual({ texts: 2, comparisons: 1 });
  });

  test("reports edits of a conflict and keeps the undo history when the buffer is replaced", async () => {
    const changes: string[] = [];
    const onChange = (value: string) => changes.push(value);
    const { rerender } = render(conflict("disk\n", "mine\n", onChange));
    const view = await compared();
    const modified = view.getModel()!.modified;
    rerender(conflict("disk\n", "merged\n", onChange));
    expect(modified.getValue()).toBe("merged\n");
    await act(async () => void modified.undo());
    expect(modified.getValue()).toBe("mine\n");
    expect(changes).toEqual(["merged\n", "mine\n"]);
  });
});
