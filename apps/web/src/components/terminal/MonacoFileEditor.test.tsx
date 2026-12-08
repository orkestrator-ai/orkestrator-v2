import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realMonacoReact from "@monaco-editor/react";
import * as realMonacoLoader from "@/lib/monaco-loader";

const realMonacoReactSnapshot = { ...realMonacoReact };
const realMonacoLoaderSnapshot = { ...realMonacoLoader };

interface MockEditorProps {
  height?: string;
  language?: string;
  value?: string;
  theme?: string;
  beforeMount?: (monaco: unknown) => void;
  onMount?: (editor: unknown, monaco: unknown) => void;
  onChange?: (value: string | undefined) => void;
  options?: Record<string, unknown>;
  loading?: unknown;
}

let renderedEditorProps: MockEditorProps | null = null;
let monacoConfigured = true;
const ensureMonacoConfiguredMock = mock(async () => {});

mock.module("@monaco-editor/react", () => ({
  ...realMonacoReactSnapshot,
  default: (props: MockEditorProps) => {
    renderedEditorProps = props;
    return (
      <textarea
        aria-label="Mock Monaco editor"
        value={props.value}
        onChange={(event) => props.onChange?.(event.currentTarget.value)}
      />
    );
  },
}));

mock.module("@/lib/monaco-loader", () => ({
  ...realMonacoLoaderSnapshot,
  isMonacoConfigured: () => monacoConfigured,
  ensureMonacoConfigured: ensureMonacoConfiguredMock,
}));

const {
  MonacoFileEditor,
  disableMonacoFileDiagnostics,
  forwardMonacoFileChange,
  registerMonacoFileSaveCommand,
  revealMonacoFileLocation,
} = await import("./MonacoFileEditor");

beforeEach(() => {
  renderedEditorProps = null;
  monacoConfigured = true;
  ensureMonacoConfiguredMock.mockReset();
  ensureMonacoConfiguredMock.mockImplementation(async () => {});
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  mock.module("@monaco-editor/react", () => realMonacoReactSnapshot);
  mock.module("@/lib/monaco-loader", () => realMonacoLoaderSnapshot);
});

describe("MonacoFileEditor integration helpers", () => {
  test("disables TypeScript, JavaScript, and JSON diagnostics", () => {
    const setTypeScriptOptions = mock((_options: unknown) => {});
    const setJavaScriptOptions = mock((_options: unknown) => {});
    const setJsonOptions = mock((_options: unknown) => {});
    const monaco = {
      typescript: {
        typescriptDefaults: { setDiagnosticsOptions: setTypeScriptOptions },
        javascriptDefaults: { setDiagnosticsOptions: setJavaScriptOptions },
      },
      json: {
        jsonDefaults: { setDiagnosticsOptions: setJsonOptions },
      },
    };

    disableMonacoFileDiagnostics(monaco as never);

    expect(setTypeScriptOptions).toHaveBeenCalledWith({
      noSemanticValidation: true,
      noSyntaxValidation: true,
    });
    expect(setJavaScriptOptions).toHaveBeenCalledWith({
      noSemanticValidation: true,
      noSyntaxValidation: true,
    });
    expect(setJsonOptions).toHaveBeenCalledWith({ validate: false });
  });

  test("registers Cmd/Ctrl+S and calls the latest save callback", () => {
    const firstSave = mock(() => {});
    const latestSave = mock(() => {});
    let onSave = firstSave;
    let command: (() => void) | undefined;
    const addCommand = mock((keybinding: number, callback: () => void) => {
      expect(keybinding).toBe(12);
      command = callback;
      return null;
    });

    registerMonacoFileSaveCommand(
      { addCommand } as never,
      { KeyMod: { CtrlCmd: 4 }, KeyCode: { KeyS: 8 } } as never,
      () => onSave,
    );

    command?.();
    onSave = latestSave;
    command?.();
    expect(firstSave).toHaveBeenCalledTimes(1);
    expect(latestSave).toHaveBeenCalledTimes(1);
  });

  test("forwards defined changes, including an empty file", () => {
    const onChange = mock((_value: string) => {});

    forwardMonacoFileChange(undefined, onChange);
    forwardMonacoFileChange("", onChange);
    forwardMonacoFileChange("updated", onChange);

    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenNthCalledWith(1, "");
    expect(onChange).toHaveBeenNthCalledWith(2, "updated");
  });

  test("validates, reveals, and focuses a transcript source location", () => {
    const validatedPosition = { lineNumber: 8, column: 3 };
    const validatePosition = mock(() => validatedPosition);
    const setPosition = mock(() => {});
    const revealPositionInCenter = mock(() => {});
    const focus = mock(() => {});
    const editor = {
      getModel: () => ({ validatePosition }),
      setPosition,
      revealPositionInCenter,
      focus,
    };

    revealMonacoFileLocation(editor as never, 80, 30);

    expect(validatePosition).toHaveBeenCalledWith({ lineNumber: 80, column: 30 });
    expect(setPosition).toHaveBeenCalledWith(validatedPosition, "transcript-link");
    expect(revealPositionInCenter).toHaveBeenCalledWith(validatedPosition);
    expect(focus).toHaveBeenCalledTimes(1);
  });
});

describe("MonacoFileEditor component", () => {
  test("wires editor configuration, diagnostics, changes, and the latest save callback", () => {
    const firstSave = mock(() => {});
    const latestSave = mock(() => {});
    const onChange = mock((_value: string) => {});
    let command: (() => void) | undefined;
    const setDiagnosticsOptions = mock((_options: unknown) => {});
    const register = mock((_language: { id: string }) => {});
    const monaco = {
      KeyMod: { CtrlCmd: 4 },
      KeyCode: { KeyS: 8 },
      typescript: {
        typescriptDefaults: { setDiagnosticsOptions },
        javascriptDefaults: { setDiagnosticsOptions },
      },
      json: {
        jsonDefaults: { setDiagnosticsOptions },
      },
      languages: {
        getLanguages: () => [] as { id: string }[],
        register,
        setMonarchTokensProvider: mock(() => ({ dispose() {} })),
        setLanguageConfiguration: mock(() => ({ dispose() {} })),
      },
    };
    const editor = {
      addCommand: mock((_keybinding: number, callback: () => void) => {
        command = callback;
        return null;
      }),
    };

    const view = renderInAppCommandScope(
      <MonacoFileEditor
        language="markdown"
        value="initial"
        isActive
        onChange={onChange}
        onSave={firstSave}
      />,
    );

    expect(renderedEditorProps?.height).toBe("100%");
    expect(renderedEditorProps?.language).toBe("markdown");
    expect(renderedEditorProps?.theme).toBe("vs-dark");
    expect(renderedEditorProps?.options).toMatchObject({
      lineNumbers: "on",
      wordWrap: "on",
      automaticLayout: true,
    });
    expect(renderedEditorProps?.loading).toBeTruthy();

    renderedEditorProps?.beforeMount?.(monaco);
    renderedEditorProps?.onMount?.(editor, monaco);
    expect(setDiagnosticsOptions).toHaveBeenCalledTimes(3);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: "dotenv" }));

    fireEvent.change(screen.getByRole("textbox", { name: "Mock Monaco editor" }), {
      target: { value: "updated" },
    });
    expect(onChange).toHaveBeenCalledWith("updated");

    command?.();
    expect(firstSave).toHaveBeenCalledTimes(1);

    view.rerender(
      <MonacoFileEditor
        language="markdown"
        value="updated"
        isActive
        onChange={onChange}
        onSave={latestSave}
      />,
    );
    command?.();
    expect(firstSave).toHaveBeenCalledTimes(1);
    expect(latestSave).toHaveBeenCalledTimes(1);
  });

  test("repeats navigation when an already-open file receives a new request", () => {
    const setPosition = mock(() => {});
    const revealPositionInCenter = mock(() => {});
    const focus = mock(() => {});
    const editor = {
      addCommand: mock(() => null),
      getModel: () => ({ validatePosition: (position: unknown) => position }),
      setPosition,
      revealPositionInCenter,
      focus,
    };
    const monaco = {
      KeyMod: { CtrlCmd: 4 },
      KeyCode: { KeyS: 8 },
    };
    const view = renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value=""
        lineNumber={10}
        navigationRequestId={1}
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );
    renderedEditorProps?.onMount?.(editor, monaco);
    expect(setPosition).toHaveBeenLastCalledWith({ lineNumber: 10, column: 1 }, "transcript-link");

    view.rerender(
      <MonacoFileEditor
        language="typescript"
        value=""
        lineNumber={20}
        columnNumber={4}
        navigationRequestId={2}
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    expect(setPosition).toHaveBeenLastCalledWith({ lineNumber: 20, column: 4 }, "transcript-link");
    expect(revealPositionInCenter).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalledTimes(2);
  });

  test("does not focus an inactive editor and focuses its pending location on activation", () => {
    const setPosition = mock(() => {});
    const revealPositionInCenter = mock(() => {});
    const focus = mock(() => {});
    const editor = {
      addCommand: mock(() => null),
      getModel: () => ({ validatePosition: (position: unknown) => position }),
      setPosition,
      revealPositionInCenter,
      focus,
    };
    const monaco = {
      KeyMod: { CtrlCmd: 4 },
      KeyCode: { KeyS: 8 },
    };
    const view = renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value=""
        lineNumber={10}
        navigationRequestId={1}
        isActive={false}
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    renderedEditorProps?.onMount?.(editor, monaco);
    expect(setPosition).toHaveBeenCalledTimes(1);
    expect(focus).not.toHaveBeenCalled();

    view.rerender(
      <MonacoFileEditor
        language="typescript"
        value=""
        lineNumber={10}
        navigationRequestId={1}
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    expect(setPosition).toHaveBeenCalledTimes(2);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  test("waits for browser Monaco configuration before mounting the editor", async () => {
    monacoConfigured = false;
    let resolveConfiguration!: () => void;
    ensureMonacoConfiguredMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveConfiguration = resolve;
        }),
    );

    renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value="const value = 1"
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    expect(screen.queryByRole("textbox", { name: "Mock Monaco editor" }) === null).toBe(true);
    resolveConfiguration();
    expect(await screen.findByRole("textbox", { name: "Mock Monaco editor" })).toBeTruthy();
  });

  test("shows a recoverable Monaco error and retries configuration", async () => {
    monacoConfigured = false;
    ensureMonacoConfiguredMock
      .mockRejectedValueOnce(new Error("worker chunk unavailable"))
      .mockResolvedValueOnce(undefined);

    renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value=""
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    expect(await screen.findByText("Failed to load editor")).toBeTruthy();
    expect(screen.queryByText("worker chunk unavailable") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("textbox", { name: "Mock Monaco editor" })).toBeTruthy();
    expect(ensureMonacoConfiguredMock).toHaveBeenCalledTimes(2);
  });

  test("keeps the retry usable after a second consecutive failure", async () => {
    monacoConfigured = false;
    ensureMonacoConfiguredMock
      .mockRejectedValueOnce(new Error("first failure"))
      .mockRejectedValueOnce(new Error("second failure"))
      .mockResolvedValueOnce(undefined);

    renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value=""
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    expect(await screen.findByText("Failed to load editor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    // A retry that fails again must return to the error state rather than
    // latching on a stale "retrying" render with no way forward.
    await waitFor(() => expect(ensureMonacoConfiguredMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Failed to load editor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("textbox", { name: "Mock Monaco editor" })).toBeTruthy();
    expect(ensureMonacoConfiguredMock).toHaveBeenCalledTimes(3);
  });

  test("ignores a configuration completion after unmount", async () => {
    monacoConfigured = false;
    let resolveConfiguration!: () => void;
    ensureMonacoConfiguredMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveConfiguration = resolve;
        }),
    );
    const view = renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value=""
        isActive
        onChange={() => {}}
        onSave={() => {}}
      />,
    );

    view.unmount();
    resolveConfiguration();
    await Promise.resolve();

    expect(renderedEditorProps).toBeNull();
  });

  test("a caller's placeholder stands in for every loading state until the editor mounts", async () => {
    monacoConfigured = false;
    let resolveConfiguration!: () => void;
    ensureMonacoConfiguredMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveConfiguration = resolve;
        }),
    );
    renderInAppCommandScope(
      <MonacoFileEditor
        language="typescript"
        value="const a = 1;"
        isActive
        onChange={() => {}}
        onSave={() => {}}
        placeholder={<div data-testid="file-placeholder" />}
      />,
    );
    // Configuring Monaco: the placeholder, not the editor's own spinner.
    expect(screen.getByTestId("file-placeholder")).toBeTruthy();
    expect(document.querySelector(".animate-spin") === null).toBe(true);

    resolveConfiguration();
    await screen.findByRole("textbox", { name: "Mock Monaco editor" });
    // The editor's own loading state is empty; the placeholder stays over it.
    expect(renderedEditorProps?.loading).toBeNull();
    expect(screen.getByTestId("file-placeholder")).toBeTruthy();

    const editor = { setPosition() {}, revealPositionInCenter() {}, focus() {}, addCommand() {} };
    const monaco = { KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 } };
    act(() => renderedEditorProps?.onMount?.(editor, monaco));
    expect(screen.queryByTestId("file-placeholder") === null).toBe(true);
  });
});
