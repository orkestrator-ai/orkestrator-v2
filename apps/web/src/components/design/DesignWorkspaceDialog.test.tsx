import { afterEach, beforeEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";
import { act, cleanup, createEvent, fireEvent, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { DesignCapabilities } from "@orkestrator/protocol/design-operations";
import type { DesignCanvas } from "@orkestrator/protocol/design-canvas";
import { resetCapabilities } from "@/lib/design-client";
import { invoke } from "@/lib/native/backend";
import { useHostPathPickerStore } from "@/lib/host-path-picker";
import { createSessionKey } from "@/lib/utils";
import { configStore } from "@/stores";
import { environmentStore } from "@/stores/environmentStore";
import { nativeComposeDraft, nativeComposeStore } from "@/stores/nativeComposeStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { Environment } from "@/types";
import type { CreatableTabType, CreateTabOptions } from "@/contexts/TerminalContext";
import type { DesignReadinessView } from "./design-launch";
import { DesignWorkspaceDialog } from "./DesignWorkspaceDialog";
import {
  deferred,
  dispatchImagePaste,
  installImagePasteSupport,
  pasteImage,
  settlePaste,
} from "./design-paste-test-support";
import { appCommandStore } from "@/test/app-command-store";
import { MAX_TABS } from "@/contexts";

// `@/lib/native/backend` is mocked once in tests/setup.ts; vary its behavior here.
const invokeMock = invoke as unknown as Mock<(command: string, args?: unknown) => Promise<unknown>>;

const canvas = {
  format: "orkdes",
  version: 1,
  id: "3f9b0c1e-2d4a-4f5b-8c6d-7e8f9a0b1c2d",
  environmentId: "env-1",
  name: "Checkout",
  revision: 1,
  frames: [],
} satisfies DesignCanvas;

const capabilities: DesignCapabilities = {
  protocolVersion: 2,
  responseVersion: 2,
  snapshot: true,
  operations: true,
  sync: true,
  save: true,
  history: true,
  lifecycle: true,
  rendererHealth: true,
  library: true,
  batch: true,
  sessions: true,
  validation: true,
  hierarchyPaging: true,
};

/** A ready backend without design sessions, so no agent link is attempted. */
const ready: DesignReadinessView = {
  backend: { state: "connected" },
  protocol: "v2",
  capabilities: { ...capabilities, sessions: false },
  storage: { state: "available" },
  renderer: { state: "ready", ready: true, message: "" },
};

const history = {
  namespace: "ns-1797197641119-8a592e14",
  installationId: "owner",
  operations: [],
  more: false,
};
function launchReply(args: unknown) {
  const { requestId, agent } = args as { requestId: string; agent: string | null };
  return {
    operationId: "operation",
    revision: 1,
    state: "succeeded",
    stage: "completed",
    requestId,
    agent,
    canvasId: canvas.id,
    frameId: null,
    linkId: null,
    tabId: agent ? "agent-tab" : null,
    actions: ["open"],
  };
}
/** Commands in call order, with `design_action` calls named by their action. */
function commandNames(): string[] {
  return invokeMock.mock.calls.map(([command, args]) =>
    command === "design_action" ? String((args as { action?: string }).action) : command,
  );
}

const originalConfig = appCommandStore(configStore).getState().config;

beforeEach(() => {
  resetCapabilities();
  useHostPathPickerStore.getState().settle(null);
  appCommandStore(paneLayoutStore).setState({
    environments: new Map([
      [
        "env-1",
        {
          root: { kind: "leaf", id: "pane-1", tabs: [], activeTabId: null },
          activePaneId: "pane-1",
          containerId: null,
        },
      ],
    ]),
    hydration: new Map([["env-1", "done"]]),
  });
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  invokeMock.mockClear();
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "enqueue_prompt_queue_message") return {};
    if (command === "get_compose_draft") return null;
    if (command === "design_get_launch") return history;
    if (command === "design_launch") return launchReply(args);
    throw new Error(`Unexpected command: ${command}`);
  });
});

afterEach(() => {
  cleanup();
  resetCapabilities();
  // After unmount, so the reset does not re-render a mounted dialog outside act().
  appCommandStore(environmentStore).setState({ environments: [] });
  invokeMock.mockImplementation(() => Promise.resolve());
  appCommandStore(configStore).setState({ config: originalConfig });
});

function mount(createTab: (type: CreatableTabType, options?: CreateTabOptions) => boolean) {
  const onOpenChange = mock((_open: boolean) => {});
  const loadReadiness = mock(async (_probe: boolean) => ready);
  renderInAppCommandScope(
    <DesignWorkspaceDialog
      open
      onOpenChange={onOpenChange}
      environmentId="env-1"
      createTab={createTab}
      loadReadiness={loadReadiness}
    />,
  );
  return { onOpenChange, loadReadiness };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const switchTo = (name: string) =>
  act(() => {
    fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });
  });

const brief = () => screen.getByRole("textbox", { name: "Design brief" }) as HTMLTextAreaElement;

describe("DesignWorkspaceDialog", () => {
  test("creating a workspace embeds its native agent in the new canvas", async () => {
    const createTab = mock((type: CreatableTabType, options?: CreateTabOptions) => {
      return appCommandStore(paneLayoutStore)
        .getState()
        .addTab(
          "pane-1",
          type === "design-canvas"
            ? {
                id: options!.tabId!,
                type: "design-canvas",
                designCanvasData: { canvasId: canvas.id },
              }
            : {
                id: options!.tabId!,
                type: "agent-native",
                embeddedIn: options?.embedIn,
                nativeAgentData: { platform: "claude", environmentId: "env-1" },
              },
          "env-1",
        );
    });
    mount(createTab);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    const tabs = appCommandStore(paneLayoutStore).getState().getAllTabs("env-1");
    const host = tabs.find((tab) => tab.type === "design-canvas")!;
    expect(createTab.mock.calls[1]?.[1]?.embedIn).toBe(host.id);
    expect(tabs.find((tab) => tab.type === "agent-native")?.embeddedIn).toBe(host.id);
  });

  function supportPaste(write?: Promise<string>) {
    const restore = installImagePasteSupport();
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          containerId: null,
          status: "running",
          environmentType: "local",
          worktreePath: "/tmp/wt",
        } as Environment,
      ],
    });
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "enqueue_prompt_queue_message") return {};
      if (command === "get_compose_draft") return null;
      const request = args as { action?: string; filePath?: string };
      if (command === "write_local_file") return write ?? `/tmp/wt/${request.filePath}`;
      if (command === "design_get_launch") return history;
      if (command === "design_launch") return launchReply(args);
      throw new Error(`Unexpected command: ${command}`);
    });
    return restore;
  }

  test("blocks immediate submission during decoding and writing, then transfers once and freezes pastes", async () => {
    const write = deferred<string>();
    const createCanvas = deferred<DesignCanvas>();
    const restore = supportPaste(write.promise);
    const handler = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => {
      if (command === "design_launch") return createCanvas.promise.then(() => launchReply(args));
      return handler(command, args);
    });
    let attachments: unknown[] = [];
    const createTab = mock((type: CreatableTabType, options?: CreateTabOptions) => {
      if (type === "claude")
        attachments = nativeComposeDraft(
          appCommandStore(nativeComposeStore).getState(),
          createSessionKey("env-1", options!.tabId!),
        ).attachments;
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("pane-1", { id: options!.tabId!, type: "plain" }, "env-1");
      return true;
    });
    try {
      mount(createTab);
      await flush();
      const submit = screen.getByRole("button", {
        name: "Create design workspace",
      }) as HTMLButtonElement;
      expect(submit.disabled).toBe(false);
      act(() => {
        dispatchImagePaste(brief());
        fireEvent.submit(submit.closest("form")!);
      });
      expect(submit.disabled).toBe(true);
      await settlePaste();
      expect(submit.disabled).toBe(true);
      expect(
        invokeMock.mock.calls.filter(([command]) => command === "write_local_file"),
      ).toHaveLength(1);
      const requestSubmit = spyOn(submit.form!, "requestSubmit");
      try {
        fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });
        expect(requestSubmit).not.toHaveBeenCalled();
      } finally {
        requestSubmit.mockRestore();
      }
      expect(createTab).not.toHaveBeenCalled();
      expect(invokeMock.mock.calls.some(([command]) => command === "design_action")).toBe(false);
      await act(async () => write.resolve("/tmp/wt/shot.png"));
      expect(submit.disabled).toBe(false);
      fireEvent.click(submit);
      await pasteImage(brief());
      expect(
        invokeMock.mock.calls.filter(([command]) => command === "write_local_file"),
      ).toHaveLength(1);
      await act(async () => createCanvas.resolve(canvas));
      expect(attachments).toHaveLength(1);
      expect(createTab.mock.calls.filter(([type]) => type === "claude")).toHaveLength(1);
    } finally {
      restore();
    }
  });

  for (const failure of ["false", "throw"] as const) {
    test(`clears the seeded image draft when agent tab creation ${failure === "false" ? "returns false" : "throws"}`, async () => {
      const restore = supportPaste();
      let key = "";
      const createTab = mock((type: CreatableTabType, options?: CreateTabOptions) => {
        if (type === "claude") {
          key = createSessionKey("env-1", options!.tabId!);
          expect(
            nativeComposeDraft(appCommandStore(nativeComposeStore).getState(), key).attachments,
          ).toHaveLength(1);
          if (failure === "throw") throw new Error("tab creation failed");
          return false;
        }
        appCommandStore(paneLayoutStore)
          .getState()
          .addTab("pane-1", { id: options!.tabId!, type: "plain" }, "env-1");
        return true;
      });
      try {
        const { onOpenChange } = mount(createTab);
        await flush();
        await pasteImage(brief());
        fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
        await flush();
        expect(key).not.toBe("");
        expect(appCommandStore(nativeComposeStore).getState().drafts.has(key)).toBe(false);
        expect(onOpenChange).not.toHaveBeenCalled();
        expect(screen.getByRole("alert")).toBeTruthy();
        expect(
          screen.getByRole("list", { name: "Attached images" }).querySelectorAll("img"),
        ).toHaveLength(1);
      } finally {
        restore();
      }
    });
  }

  test("refuses launch visibly when the draft merge rejects the images", async () => {
    const restore = supportPaste();
    // Exercise the defensive boundary independently of the paste-cap gate.
    const module = await import("./design-prompt-images");
    const merge = spyOn(module, "addDesignImagesToDraft").mockReturnValue(false);
    const createTab = mock((_type: CreatableTabType, options?: CreateTabOptions) => {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("pane-1", { id: options!.tabId!, type: "plain" }, "env-1");
      return true;
    });
    try {
      const { onOpenChange } = mount(createTab);
      await flush();
      await pasteImage(brief());
      fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
      await flush();
      expect(merge).toHaveBeenCalledTimes(1);
      expect(createTab.mock.calls.some(([type]) => type === "claude")).toBe(false);
      expect(screen.getByRole("alert").textContent).toContain("Too many images");
      expect(onOpenChange).not.toHaveBeenCalled();
    } finally {
      merge.mockRestore();
      restore();
    }
  });

  test("clears staged images and discards a pending completion when environment changes", async () => {
    const restore = supportPaste();
    const loadReadiness = async () => ready;
    const props = {
      open: true,
      onOpenChange: mock(),
      createTab: () => true,
      loadReadiness,
    };
    const view = renderInAppCommandScope(
      <DesignWorkspaceDialog {...props} environmentId="env-1" />,
    );
    try {
      await flush();
      await pasteImage(brief());
      const old = deferred<string>();
      invokeMock.mockImplementationOnce(() => old.promise);
      await pasteImage(brief());
      view.rerender(<DesignWorkspaceDialog {...props} environmentId="env-2" />);
      await flush();
      expect(screen.queryByRole("list", { name: "Attached images" }) === null).toBe(true);
      await act(async () => old.resolve("/tmp/wt/stale.png"));
      expect(screen.queryByRole("list", { name: "Attached images" }) === null).toBe(true);
    } finally {
      restore();
    }
  });

  test("probes readiness once when opened", async () => {
    const { loadReadiness } = mount(() => true);
    await flush();
    expect(loadReadiness.mock.calls).toEqual([[true]]);
    expect(screen.queryByLabelText("Design readiness") === null).toBe(true);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "New design",
      "Open design",
      "Saved designs",
    ]);
  });

  test("switching modes preserves the draft brief", async () => {
    mount(() => true);
    await flush();
    fireEvent.change(brief(), { target: { value: "A calmer checkout" } });
    await switchTo("Open design");
    expect(screen.queryByRole("textbox", { name: "Design brief" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Choose .orkdes file…" })).toBeTruthy();
    await switchTo("New design");
    expect(brief().value).toBe("A calmer checkout");
  });

  test("Open design uses the host path picker and offers recovery after its tab cannot open", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "design_import_host_file") return canvas;
      throw new Error(`Unexpected command: ${command}`);
    });
    let canOpen = false;
    const createTab = mock(() => canOpen);
    const { onOpenChange } = mount(createTab);
    await flush();
    await switchTo("Open design");
    fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
    const request = useHostPathPickerStore.getState().request;
    expect(request?.mode).toBe("file");
    await act(async () =>
      useHostPathPickerStore.getState().settle("/home/me/designs/import.orkdes"),
    );
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("design_import_host_file", {
      environmentId: "env-1",
      path: "/home/me/designs/import.orkdes",
    });
    expect(screen.getByRole("status").textContent).toContain("Imported");
    canOpen = true;
    fireEvent.click(screen.getByRole("button", { name: "Open design" }));
    expect(createTab).toHaveBeenLastCalledWith("design-canvas", {
      canvasId: canvas.id,
      designPlacement: "split",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(
      invokeMock.mock.calls.filter(([command]) => command === "design_import_host_file"),
    ).toHaveLength(1);
  });

  test("an explicitly unsupported host import offers the legacy document upload", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "design_import_host_file")
        throw new Error("Unknown backend command: design_import_host_file");
      if (command === "design_import") return canvas;
      throw new Error(`Unexpected command: ${command}`);
    });
    const createTab = mock(() => true);
    mount(createTab);
    await flush();
    await switchTo("Open design");
    fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
    await act(async () => useHostPathPickerStore.getState().settle("/tmp/old.orkdes"));
    expect(screen.getByRole("alert").textContent).toContain("Upload");
    const document = JSON.stringify(canvas);
    fireEvent.change(screen.getByLabelText("Import .orkdes"), {
      target: {
        files: [
          {
            name: "old.orkdes",
            type: "application/json",
            size: document.length,
            text: async () => document,
          },
        ],
      },
    });
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("design_import", { environmentId: "env-1", document });
    expect(createTab).toHaveBeenCalledTimes(1);
  });

  test("ambiguous host import failures do not offer a second import path", async () => {
    invokeMock.mockRejectedValue(new Error("Network disconnected"));
    mount(() => true);
    await flush();
    await switchTo("Open design");
    fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
    await act(async () => useHostPathPickerStore.getState().settle("/tmp/uncertain.orkdes"));
    expect(screen.queryByLabelText("Import .orkdes") === null).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("unreachable");
  });

  test("picker cancellation releases busy state without importing", async () => {
    const createTab = mock(() => true);
    mount(createTab);
    await flush();
    await switchTo("Open design");
    fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
    await act(async () => useHostPathPickerStore.getState().settle(null));
    expect(invokeMock).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Choose .orkdes file…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  for (const scopeChange of ["environment", "backend"] as const) {
    for (const phase of ["picker", "import"] as const) {
      test(`ignores a stale ${phase} after switching ${scopeChange}, and releases busy state`, async () => {
        const pending = deferred<DesignCanvas>();
        invokeMock.mockImplementation(async () => pending.promise);
        const createTab = mock(() => true);
        const props = {
          open: true,
          onOpenChange: mock(() => {}),
          createTab,
          loadReadiness: async () => ready,
        };
        const rendered = renderInAppCommandScope(
          <DesignWorkspaceDialog {...props} environmentId="env-1" />,
        );
        await flush();
        await switchTo("Open design");
        fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
        if (phase === "import") {
          act(() => useHostPathPickerStore.getState().settle("/tmp/stale.orkdes"));
          await flush();
        }
        const gateway = window.orkestratorGateway;
        if (scopeChange === "backend")
          window.orkestratorGateway = { enabled: true, baseUrl: "https://other.invalid" };
        rendered.rerender(
          <DesignWorkspaceDialog
            {...props}
            environmentId={scopeChange === "environment" ? "env-2" : "env-1"}
          />,
        );
        await flush();
        if (phase === "picker")
          await act(async () => useHostPathPickerStore.getState().settle("/tmp/stale.orkdes"));
        else await act(async () => pending.resolve(canvas));
        expect(createTab).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert") === null).toBe(true);
        expect(
          (screen.getByRole("button", { name: "Choose .orkdes file…" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
        expect(invokeMock.mock.calls).toHaveLength(phase === "import" ? 1 : 0);
        window.orkestratorGateway = gateway;
      });
    }
  }

  test("Saved designs is reachable and reopens a closed private canvas", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "design_library")
        return {
          ok: true,
          value: {
            entries: [
              {
                id: canvas.id,
                name: canvas.name,
                revision: canvas.revision,
                modifiedAt: "",
                createdAt: "",
                frameCount: 0,
                state: "live",
                validation: { invalid: 0, unvalidated: 0 },
              },
            ],
            total: 1,
            quota: {
              live: 1,
              liveLimit: 256,
              deleted: 0,
              deletedLimit: 0,
              deletedBytes: 0,
              deletedBytesLimit: 0,
            },
          },
        };
      throw new Error("Unexpected library command");
    });
    const createTab = mock(() => true);
    mount(createTab);
    await flush();
    await switchTo("Saved designs");
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /Checkout/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open beside" }));
    expect(createTab).toHaveBeenCalledWith("design-canvas", {
      canvasId: canvas.id,
      designPlacement: "split",
    });
  });

  test("Open design rejects a picked file that is not .orkdes", async () => {
    mount(() => true);
    await flush();
    await switchTo("Open design");
    fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
    await act(async () => useHostPathPickerStore.getState().settle("/home/me/notes.txt"));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Choose an .orkdes design file.");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  test("layout failure keeps the saved workspace and offers recovery", async () => {
    const createTab = mock((_type: CreatableTabType, _options?: CreateTabOptions) => false);
    const { onOpenChange } = mount(createTab);
    await flush();
    fireEvent.change(brief(), { target: { value: "Keep me" } });
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(createTab.mock.calls.map((call) => call[0])).toEqual(["design-canvas"]);
    expect(commandNames()).toEqual(["design_get_launch", "design_launch"]);
    expect(screen.getByRole("alert").textContent).toContain("Could not open a tab");
    expect(screen.getByRole("button", { name: "Open design" })).toBeTruthy();
    expect(brief().value).toBe("Keep me");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  test("failure after the agent tab exists offers to open the kept design", async () => {
    const createTab = mock((type: CreatableTabType, options?: CreateTabOptions) => {
      if (type === "design-canvas") return true;
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("pane-1", { id: options!.tabId!, type: "plain" }, "env-1");
      throw new Error("agent mount failed");
    });
    const { onOpenChange } = mount(createTab);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    const agentCall = createTab.mock.calls.find((call) => call[0] === "claude");
    expect(agentCall?.[1]).toMatchObject({
      agentLaunchMode: "native",
      displayTitle: "Design",
    });
    // No brief: nothing is sent, and the canvas context waits in the composer.
    expect(agentCall?.[1]?.initialPrompt).toBeUndefined();
    const contextDraft = nativeComposeDraft(
      appCommandStore(nativeComposeStore).getState(),
      createSessionKey("env-1", agentCall![1]!.tabId!),
    );
    expect(contextDraft.annotations).toHaveLength(1);
    expect(contextDraft.annotations[0]!.source).toBe("design");
    expect(contextDraft.annotations[0]!.text).toContain(`Canvas ID: ${canvas.id}`);
    expect(commandNames()).not.toContain("design_prepare");
    expect(screen.getByRole("alert").textContent).toContain("agent mount failed");
    fireEvent.click(screen.getByRole("button", { name: "Open design" }));
    expect(createTab.mock.calls.at(-1)).toEqual([
      "design-canvas",
      { canvasId: canvas.id, designPlacement: "split" },
    ]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("a pasted image and brief travel only in the backend request", async () => {
    const restore = supportPaste();
    try {
      const createTab = mock((_type: CreatableTabType, _options?: CreateTabOptions) => true);
      mount(createTab);
      await flush();
      await pasteImage(brief());
      fireEvent.change(brief(), { target: { value: "Sketch this" } });
      fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
      await flush();
      expect(invokeMock.mock.calls.find(([name]) => name === "design_launch")?.[1]).toMatchObject({
        brief: "Sketch this",
        attachments: [{ type: "image", path: expect.stringContaining("/tmp/wt/") }],
      });
      expect(createTab.mock.calls[1]?.[1]?.initialPrompt).toBeUndefined();
      expect(commandNames()).not.toContain("enqueue_prompt_queue_message");
    } finally {
      restore();
    }
  });

  test("a lost reply reads the same key and opens the recovered resource", async () => {
    let saved: ReturnType<typeof launchReply> | undefined;
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "design_get_launch") {
        if (saved) expect(args).toMatchObject({ requestId: saved.requestId });
        return { ...history, operations: saved ? [saved] : [] };
      }
      saved = launchReply(args);
      throw new Error("lost");
    });
    const tab = mock(() => true);
    mount(tab);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(commandNames()).toEqual(["design_get_launch", "design_launch", "design_get_launch"]);
    expect(tab).toHaveBeenCalledTimes(2);
  });
  test("a plain HTTP origin without randomUUID still launches with a UUID", async () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    try {
      mount(mock(() => true));
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
      await flush();
    } finally {
      Object.defineProperty(crypto, "randomUUID", { value: original, configurable: true });
    }
    const request = invokeMock.mock.calls.find(([name]) => name === "design_launch")?.[1] as {
      requestId: string;
    };
    expect(request.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("closing during an import releases busy state and drops the late result", async () => {
    const pending = deferred<DesignCanvas>();
    invokeMock.mockImplementation(async (command) => {
      if (command === "design_import_host_file") return pending.promise;
      if (command === "design_get_launch") return history;
      throw new Error(`Unexpected command: ${command}`);
    });
    const createTab = mock(() => true);
    const props = {
      onOpenChange: mock(() => {}),
      createTab,
      environmentId: "env-1",
      loadReadiness: async () => ready,
    };
    const rendered = renderInAppCommandScope(<DesignWorkspaceDialog {...props} open />);
    await flush();
    await switchTo("Open design");
    fireEvent.click(screen.getByRole("button", { name: "Choose .orkdes file…" }));
    await act(async () => useHostPathPickerStore.getState().settle("/tmp/slow.orkdes"));
    rendered.rerender(<DesignWorkspaceDialog {...props} open={false} />);
    await flush();
    await act(async () => pending.resolve(canvas));
    rendered.rerender(<DesignWorkspaceDialog {...props} open />);
    await flush();
    expect(createTab).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Choose .orkdes file…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    await switchTo("New design");
    expect(
      (screen.getByRole("button", { name: "Create design workspace" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  test("checking a context-only launch that finished later opens its agent with the design context", async () => {
    let saved: ReturnType<typeof launchReply> | undefined;
    let running = true;
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "get_compose_draft") return null;
      if (command === "design_get_launch") {
        if (!saved) return history;
        const answer = running
          ? { ...saved, state: "running", stage: "create-document", actions: ["refresh"] }
          : saved;
        return { ...history, operations: [answer] };
      }
      if (command === "design_launch") {
        saved = launchReply(args);
        throw new Error("lost");
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const createTab = mock((_type: CreatableTabType, options?: CreateTabOptions) => {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("pane-1", { id: options!.tabId!, type: "plain" }, "env-1");
      return true;
    });
    const { onOpenChange } = mount(createTab);
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Submitted name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Launch not confirmed");
    // Edits made after the launch never reach it.
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Edited later" },
    });
    running = false;
    fireEvent.click(screen.getByRole("button", { name: "Check launch" }));
    await flush();
    expect(createTab.mock.calls.map(([type]) => type)).toEqual(["design-canvas", "claude"]);
    const agentOptions = createTab.mock.calls.find(([type]) => type === "claude")![1]!;
    expect(agentOptions.tabId).toBe("agent-tab");
    const draft = nativeComposeDraft(
      appCommandStore(nativeComposeStore).getState(),
      createSessionKey("env-1", "agent-tab"),
    );
    expect(draft.annotations.map((annotation) => annotation.source)).toEqual(["design"]);
    expect(draft.annotations[0]!.text).toContain("Submitted name");
    expect(commandNames().filter((name) => name === "design_launch")).toHaveLength(1);
    expect(commandNames()).not.toContain("enqueue_prompt_queue_message");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("a launch refused before admission shows the reason and lets a new request start", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "design_get_launch") return history;
      if (command === "design_launch") throw new Error("Design agent disabled");
      throw new Error(`Unexpected command: ${command}`);
    });
    mount(mock(() => true));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Design agent disabled");
    expect(screen.queryByRole("button", { name: "Check launch" }) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    const requests = invokeMock.mock.calls
      .filter(([name]) => name === "design_launch")
      .map(([, args]) => (args as { requestId: string }).requestId);
    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toBe(requests[1]);
  });

  test("a pending launch can be checked while a blocker stops new launches", async () => {
    let saved: ReturnType<typeof launchReply> | undefined;
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "design_get_launch") {
        if (saved) expect(args).toMatchObject({ requestId: saved.requestId });
        return { ...history, operations: saved ? [saved] : [] };
      }
      if (command === "design_launch") {
        saved = { ...launchReply(args), state: "running", actions: ["refresh"] };
        throw new Error("lost");
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const createTab = mock(() => true);
    mount(createTab);
    await flush();
    fireEvent.change(brief(), { target: { value: "Sketch" } });
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Launch not confirmed");
    // The layout fills up in the background: a fresh launch is blocked, a check is not.
    act(() => {
      const layouts = appCommandStore(paneLayoutStore);
      for (let index = 0; index < MAX_TABS; index++)
        layouts.getState().addTab("pane-1", { id: `filler-${index}`, type: "plain" }, "env-1");
    });
    expect(document.getElementById("design-create-blocker")?.textContent).toMatch(/tab/i);
    saved = { ...saved!, state: "succeeded", actions: ["open"] };
    const check = screen.getByRole("button", { name: "Check launch" }) as HTMLButtonElement;
    expect(check.disabled).toBe(false);
    fireEvent.click(check);
    await flush();
    expect(commandNames().at(-1)).toBe("design_get_launch");
    expect(commandNames().filter((name) => name === "design_launch")).toHaveLength(1);
    // The full layout refuses the tab, and says so.
    expect(screen.getByRole("alert").textContent).toBeTruthy();
  });

  test("a pasted image can be removed before launch", async () => {
    const restorePaste = installImagePasteSupport();
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          containerId: null,
          status: "running",
          environmentType: "local",
          worktreePath: "/tmp/wt",
        } as Environment,
      ],
    });
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      const request = args as { worktreePath?: string; filePath?: string };
      if (command === "write_local_file") return `${request.worktreePath}/${request.filePath}`;
      throw new Error(`Unexpected command: ${command}`);
    });
    try {
      mount(() => true);
      await flush();
      await pasteImage(brief());
      const remove = screen.getByRole("button", {
        name: /^Remove clipboard-.*\.png$/,
      });
      fireEvent.click(remove);
      expect(screen.queryByRole("list", { name: "Attached images" }) === null).toBe(true);
    } finally {
      restorePaste();
    }
  });

  test("a blank canvas needs no agent and closes when opened", async () => {
    appCommandStore(configStore).setState({
      config: {
        ...originalConfig,
        global: { ...originalConfig.global, enabledAgentPlatforms: [] },
      },
    });
    const createTab = mock((_type: CreatableTabType, _options?: CreateTabOptions) => true);
    const { onOpenChange } = mount(createTab);
    await flush();
    expect(screen.queryByRole("textbox", { name: "Design brief" }) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Create blank canvas" }));
    await flush();
    expect(createTab.mock.calls).toHaveLength(1);
    expect(createTab.mock.calls[0]?.[1]).toMatchObject({
      canvasId: canvas.id,
      designPlacement: "current",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  function installLaunchCommands(read: () => Promise<unknown>) {
    invokeMock.mockImplementation(async (command, args) =>
      command === "design_get_launch" ? read() : launchReply(args),
    );
  }
  test("without a brief the agent opens with no automatic prompt", async () => {
    const createTab = mock((_type: CreatableTabType, options?: CreateTabOptions) => {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab("pane-1", { id: options!.tabId!, type: "plain" }, "env-1");
      return true;
    });
    const onOpenChange = mock();
    renderInAppCommandScope(
      <DesignWorkspaceDialog
        open
        onOpenChange={onOpenChange}
        environmentId="env-1"
        createTab={createTab}
        loadReadiness={async () => ready}
      />,
    );
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(createTab.mock.calls.map(([type]) => type)).toEqual(["design-canvas", "claude"]);
    const agentOptions = createTab.mock.calls.find(([type]) => type === "claude")![1]!;
    expect(agentOptions.initialPrompt).toBeUndefined();
    expect(agentOptions.lockNativePlatform).toBe(true);
    expect(
      invokeMock.mock.calls.some(([command]) => command === "enqueue_prompt_queue_message"),
    ).toBe(false);
    const draft = nativeComposeDraft(
      appCommandStore(nativeComposeStore).getState(),
      createSessionKey("env-1", agentOptions.tabId!),
    );
    expect(draft.text).toBe("");
    expect(draft.annotations.map((annotation) => annotation.source)).toEqual(["design"]);
    expect(draft.annotations[0]!.text).toContain(`Canvas ID: ${canvas.id}`);
    expect(draft.annotations[0]!.text).not.toContain("propose an initial design mockup");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("clears the context-only draft when the agent tab cannot open", async () => {
    let agentSessionKey: string | undefined;
    const drafts = appCommandStore(nativeComposeStore);
    const createTab = mock((type: CreatableTabType, options?: CreateTabOptions) => {
      if (type === "design-canvas") return true;
      agentSessionKey = createSessionKey("env-1", options!.tabId!);
      expect(drafts.getState().drafts.get(agentSessionKey)?.annotations).toHaveLength(1);
      return false;
    });
    const { onOpenChange } = mount(createTab);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Could not open the design agent tab");
    expect(agentSessionKey).toBeDefined();
    expect(drafts.getState().drafts.has(agentSessionKey!)).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  for (const scopeChange of ["environment", "backend"] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      test(`a capability ${outcome} after switching ${scopeChange} creates no stale canvas or tabs`, async () => {
        const pending = deferred<unknown>();
        installLaunchCommands(() => pending.promise);
        const createTab = mock(() => true);
        const onOpenChange = mock();
        const props = {
          open: true,
          onOpenChange,
          createTab,
          loadReadiness: () => new Promise<DesignReadinessView>(() => {}),
        };
        const rendered = renderInAppCommandScope(
          <DesignWorkspaceDialog {...props} environmentId="env-1" />,
        );
        await flush();
        fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
        await flush();
        expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(["design_get_launch"]);
        const gateway = window.orkestratorGateway;
        try {
          if (scopeChange === "backend")
            window.orkestratorGateway = { enabled: true, baseUrl: "https://other.invalid" };
          rendered.rerender(
            <DesignWorkspaceDialog
              {...props}
              environmentId={scopeChange === "environment" ? "env-2" : "env-1"}
            />,
          );
          await flush();
          await act(async () => {
            if (outcome === "resolve") pending.resolve(history);
            else pending.reject(new Error("Network disconnected"));
          });
          await flush();
          expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(["design_get_launch"]);
          expect(createTab).not.toHaveBeenCalled();
          expect(onOpenChange).not.toHaveBeenCalled();
          expect(appCommandStore(nativeComposeStore).getState().drafts.size).toBe(0);
          expect(screen.queryByRole("alert") === null).toBe(true);
          if (scopeChange === "backend")
            expect(
              (screen.getByRole("button", { name: "Create design workspace" }) as HTMLButtonElement)
                .disabled,
            ).toBe(false);
        } finally {
          window.orkestratorGateway = gateway;
        }
      });
    }
  }

  test("a blank name is rejected before anything is created", async () => {
    const createTab = mock(() => true);
    mount(createTab);
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create design workspace" }));
    await flush();
    expect(screen.getByText("Enter a name for the design.")).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
  });

  test("an old backend shows upgrade guidance and Check again recovers after upgrade", async () => {
    let upgraded = false;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "design_capabilities") {
        if (!upgraded) throw new Error("Unknown backend command: design_capabilities");
        return { ok: true, value: capabilities };
      }
      if (command === "design_readiness")
        return {
          ok: true,
          value: { storage: { available: true }, renderer: ready.renderer },
        };
      throw new Error(`Unexpected command: ${command}`);
    });
    renderInAppCommandScope(
      <DesignWorkspaceDialog
        open
        onOpenChange={() => {}}
        environmentId="env-1"
        createTab={() => true}
      />,
    );
    await flush();
    const create = screen.getByRole("button", {
      name: "Create design workspace",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText(/too old.*[Uu]pdate/)).toBeTruthy();
    expect(screen.queryByText(/Reconnect to the backend/) === null).toBe(true);
    expect(commandNames()).toEqual(["design_capabilities"]);

    upgraded = true;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await flush();
    expect(create.disabled).toBe(false);
    expect(screen.queryByText(/too old/) === null).toBe(true);
    expect(commandNames()).toEqual([
      "design_capabilities",
      "design_capabilities",
      "design_readiness",
    ]);
  });

  test("an unavailable renderer blocks creation but not opening", async () => {
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <DesignWorkspaceDialog
        open
        onOpenChange={onOpenChange}
        environmentId="env-1"
        createTab={() => true}
        loadReadiness={async () => ({
          ...ready,
          renderer: {
            state: "missing-executable",
            ready: false,
            message: "install",
          },
        })}
      />,
    );
    await flush();
    const create = screen.getByRole("button", {
      name: "Create design workspace",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText(/Creating a design needs the renderer/)).toBeTruthy();
    await switchTo("Open design");
    expect(screen.getByText(/an opened design will be stored unvalidated/)).toBeTruthy();
  });

  describe("Cmd/Ctrl+Enter", () => {
    /** A `createTab` that adds the tab to the layout, as the real one does. */
    const addingCreateTab = () =>
      mock((type: CreatableTabType, options?: CreateTabOptions) => {
        return appCommandStore(paneLayoutStore)
          .getState()
          .addTab(
            "pane-1",
            type === "design-canvas"
              ? {
                  id: options!.tabId!,
                  type: "design-canvas",
                  designCanvasData: { canvasId: canvas.id },
                }
              : {
                  id: options!.tabId!,
                  type: "agent-native",
                  embeddedIn: options?.embedIn,
                  nativeAgentData: { platform: "claude", environmentId: "env-1" },
                },
            "env-1",
          );
      });
    const createCanvasCalls = () =>
      commandNames().filter((command) => command === "design_launch").length;

    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      test(`${Object.keys(modifier)[0]}+Enter in the brief creates the workspace like the button`, async () => {
        const createTab = addingCreateTab();
        const { onOpenChange } = mount(createTab);
        await flush();
        fireEvent.change(brief(), { target: { value: "A calmer checkout" } });
        const event = createEvent.keyDown(brief(), { key: "Enter", ...modifier });
        fireEvent(brief(), event);
        expect(event.defaultPrevented).toBe(true);
        await flush();
        expect(createCanvasCalls()).toBe(1);
        expect(createTab.mock.calls.map(([type]) => type)).toEqual(["design-canvas", "claude"]);
        expect(invokeMock.mock.calls.find(([name]) => name === "design_launch")?.[1]).toMatchObject(
          { brief: "A calmer checkout" },
        );
        expect(onOpenChange).toHaveBeenCalledWith(false);
      });
    }

    test("works from any field of the dialog, not only the brief", async () => {
      const createTab = addingCreateTab();
      mount(createTab);
      await flush();
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Initial frame" }), {
        key: "Enter",
        metaKey: true,
      });
      await flush();
      expect(createCanvasCalls()).toBe(1);
      // The focused Select did not open on the chord.
      expect(screen.queryByRole("listbox") === null).toBe(true);
    });

    test("plain Enter, Shift+Enter and Alt+Enter in the brief never submit", async () => {
      const createTab = addingCreateTab();
      mount(createTab);
      await flush();
      for (const extra of [
        {},
        { shiftKey: true },
        { metaKey: true, shiftKey: true },
        { ctrlKey: true, altKey: true },
      ]) {
        const event = createEvent.keyDown(brief(), { key: "Enter", ...extra });
        fireEvent(brief(), event);
        // Left to the textarea, which inserts the new line.
        expect(event.defaultPrevented).toBe(false);
      }
      await flush();
      expect(invokeMock).not.toHaveBeenCalled();
      expect(createTab).not.toHaveBeenCalled();
    });

    test("Enter that confirms an IME composition, or a held key, does not submit", async () => {
      const createTab = addingCreateTab();
      mount(createTab);
      await flush();
      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true, isComposing: true });
      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true, keyCode: 229 });
      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true, repeat: true });
      await flush();
      expect(invokeMock).not.toHaveBeenCalled();
      expect(createTab).not.toHaveBeenCalled();
    });

    test("does nothing while the create button is disabled", async () => {
      renderInAppCommandScope(
        <DesignWorkspaceDialog
          open
          onOpenChange={() => {}}
          environmentId="env-1"
          createTab={null}
          loadReadiness={async () => ready}
        />,
      );
      await flush();
      const create = screen.getByRole("button", {
        name: "Create design workspace",
      }) as HTMLButtonElement;
      expect(create.disabled).toBe(true);
      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });
      await flush();
      expect(invokeMock).not.toHaveBeenCalled();
    });

    test("an invalid name is refused as on a click", async () => {
      const createTab = addingCreateTab();
      mount(createTab);
      await flush();
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
        target: { value: "   " },
      });
      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });
      await flush();
      expect(screen.getByText("Enter a name for the design.")).toBeTruthy();
      expect(invokeMock).not.toHaveBeenCalled();
      expect(createTab).not.toHaveBeenCalled();
    });

    test("an empty required name triggers form constraint validation", async () => {
      const createTab = addingCreateTab();
      mount(createTab);
      await flush();
      const name = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
      const invalid = mock(() => {});
      const submit = mock(() => {});
      name.addEventListener("invalid", invalid);
      name.form!.addEventListener("submit", submit);
      fireEvent.change(name, { target: { value: "" } });

      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });

      expect(name.validity.valueMissing).toBe(true);
      expect(invalid).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
      await flush();
      expect(invokeMock).not.toHaveBeenCalled();
      expect(createTab).not.toHaveBeenCalled();
    });

    test("a held shortcut on Initial frame keeps the menu closed and creates once", async () => {
      const pending = deferred<DesignCanvas>();
      invokeMock.mockImplementation(async (command: string, args?: unknown) => {
        if (command === "enqueue_prompt_queue_message") return {};
        if (command === "get_compose_draft") return null;
        if (command === "design_get_launch") return history;
        if (command === "design_launch") return pending.promise.then(() => launchReply(args));
        throw new Error(`Unexpected command: ${command}`);
      });
      const createTab = addingCreateTab();
      mount(createTab);
      await flush();
      const frame = screen.getByRole("combobox", { name: "Initial frame" });
      act(() => frame.focus());
      fireEvent.keyDown(frame, { key: "Enter", metaKey: true });
      await flush();
      expect(screen.getByRole("button", { name: "Opening…" })).toBeTruthy();
      fireEvent.keyDown(frame, { key: "Enter", metaKey: true, repeat: true });
      expect(frame.getAttribute("aria-expanded")).toBe("false");
      fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });
      fireEvent.keyDown(brief(), { key: "Enter", ctrlKey: true });
      await flush();
      expect(createCanvasCalls()).toBe(1);
      await act(async () => pending.resolve(canvas));
      await flush();
      expect(createCanvasCalls()).toBe(1);
      expect(createTab.mock.calls.filter(([type]) => type === "design-canvas")).toHaveLength(1);
    });

    test("on Open design it opens the file picker like Choose .orkdes file…", async () => {
      mount(() => true);
      await flush();
      await switchTo("Open design");
      fireEvent.keyDown(screen.getByRole("button", { name: "Choose .orkdes file…" }), {
        key: "Enter",
        ctrlKey: true,
      });
      await flush();
      expect(useHostPathPickerStore.getState().request?.mode).toBe("file");
      // A second chord while the picker is open does not ask again.
      const first = useHostPathPickerStore.getState().request;
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Design workspace" }), {
        key: "Enter",
        metaKey: true,
      });
      await flush();
      expect(useHostPathPickerStore.getState().request).toBe(first);
      await act(async () => useHostPathPickerStore.getState().settle(null));
    });

    test("on Open design without an environment the shortcut does not open the picker", async () => {
      renderInAppCommandScope(
        <DesignWorkspaceDialog
          open
          onOpenChange={() => {}}
          environmentId=""
          createTab={() => true}
          loadReadiness={async () => ready}
        />,
      );
      await flush();
      await switchTo("Open design");
      const chooseFile = screen.getByRole("button", {
        name: "Choose .orkdes file…",
      }) as HTMLButtonElement;
      expect(chooseFile.disabled).toBe(true);
      const tab = screen.getByRole("tab", { name: "Open design" });
      const event = createEvent.keyDown(tab, { key: "Enter", ctrlKey: true });
      fireEvent(tab, event);
      await flush();
      expect(event.defaultPrevented).toBe(true);
      expect(useHostPathPickerStore.getState().request ?? null).toBe(null);
    });

    test("on Saved designs the shortcut keeps Sort designs closed and plain Enter opens it", async () => {
      invokeMock.mockImplementation(async (command) => {
        if (command === "design_library")
          return {
            ok: true,
            value: {
              entries: [],
              total: 0,
              quota: {
                live: 0,
                liveLimit: 256,
                deleted: 0,
                deletedLimit: 0,
                deletedBytes: 0,
                deletedBytesLimit: 0,
              },
            },
          };
        throw new Error(`Unexpected command: ${command}`);
      });
      const createTab = mock(() => true);
      mount(createTab);
      await flush();
      await switchTo("Saved designs");
      await flush();
      const before = invokeMock.mock.calls.length;
      const sort = screen.getByRole("combobox", { name: "Sort designs" });
      act(() => sort.focus());
      for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
        const event = createEvent.keyDown(sort, { key: "Enter", ...modifier });
        fireEvent(sort, event);
        expect(event.defaultPrevented).toBe(true);
        expect(sort.getAttribute("aria-expanded")).toBe("false");
      }
      await flush();
      expect(invokeMock.mock.calls.length).toBe(before);
      expect(createTab).not.toHaveBeenCalled();
      expect(useHostPathPickerStore.getState().request ?? null).toBe(null);
      fireEvent.keyDown(sort, { key: "Enter" });
      expect(screen.getByRole("listbox")).toBeTruthy();
    });
  });
});
