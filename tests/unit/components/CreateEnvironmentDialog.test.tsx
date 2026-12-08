import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { configStore } from "@/stores/configStore";
import { agentModelCatalogStore } from "@/stores/agentModelCatalogStore";
import { invoke } from "@/lib/native/backend";
import { mockReadImage } from "../../mocks/clipboard";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
} from "../../mocks/sonner";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import type { CreateFeatureBuildInput } from "@orkestrator/protocol/feature-build";
import type { ClaudeOptions } from "@/components/environments/CreateEnvironmentDialog";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

// Attachment cases allocate and encode tens of megabytes. Under the aggregate
// suite that work can legitimately outlive Bun's generic five-second budget.
jest.setTimeout(30_000);

const {
  CreateEnvironmentDialog,
  getEncodedImageSizeError,
  pngFilenameForDroppedImage,
  resolveAgentDefaults,
} = await import("../../../apps/web/src/components/environments/CreateEnvironmentDialog");
const defaultConfig = structuredClone(appCommandStore(configStore).getInitialState().config);
const defaultClaudeModels = appCommandStore(agentModelCatalogStore).getInitialState().claudeModels;
const defaultCodexModels = appCommandStore(agentModelCatalogStore).getInitialState().codexModels;
const invokeMock = invoke as ReturnType<typeof mock>;

if (typeof globalThis.ImageData === "undefined") {
  (globalThis as Record<string, unknown>).ImageData = class ImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;

    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
const putImageData = mock(() => {});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function rgbaBuffer(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height * 4);
}

function attachmentDataTransfer(files: File[], types: string[] = ["Files"]) {
  return { files, types, dropEffect: "copy" };
}

const AGENT_MODEL_PICKER_NAME = "Agent, model and reasoning";

/** Serves `models` as the durable OpenCode catalogue for `projectId`. */
function mockOpenCodeCatalogCache(
  projectId: string,
  models: Array<{ id: string; name: string; provider: string; variants?: string[] }>,
) {
  invokeMock.mockImplementation((command: string) => {
    if (command === "get_opencode_model_catalog_cache") {
      return Promise.resolve({
        schemaVersion: 2,
        projectId,
        catalogVersion: "catalog-v1",
        updatedAt: "2026-07-27T12:00:00.000Z",
        models,
      });
    }
    if (command === "get_opencode_model_preferences") {
      return Promise.resolve({ recent: [], favorite: [], variant: {} });
    }
    return Promise.resolve(undefined);
  });
}

function getAgentModelPicker() {
  return screen.getByRole("combobox", { name: AGENT_MODEL_PICKER_NAME });
}

function openAgentModelPicker() {
  const picker = getAgentModelPicker();
  if (picker.getAttribute("aria-expanded") !== "true") {
    fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
  }
  const platform = picker
    .querySelector("[data-native-model-platform]")
    ?.getAttribute("data-native-model-platform");
  if (platform) {
    const catalog = screen.queryByRole("button", { name: `${platform} models` });
    if (catalog && catalog.getAttribute("aria-pressed") !== "true") {
      fireEvent.click(catalog);
    }
  }
  return picker;
}

async function selectAgentPlatform(label: "Claude" | "Codex" | "Cursor" | "Grok" | "OpenCode") {
  openAgentModelPicker();
  fireEvent.click(await screen.findByRole("button", { name: `${label.toLowerCase()} models` }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(getAgentModelPicker().getAttribute("aria-expanded")).toBe("false"));
}

async function selectAgentModel(name: string | RegExp) {
  const picker = openAgentModelPicker();
  const platform = picker
    .querySelector("[data-native-model-platform]")
    ?.getAttribute("data-native-model-platform");
  if (platform) {
    fireEvent.click(screen.getByRole("button", { name: `${platform} models` }));
  }
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
}

async function selectReasoning(name: string) {
  openAgentModelPicker();
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
}

describe("resolveAgentDefaults", () => {
  beforeEach(() => {
    cleanup();
    appCommandStore(configStore).setState({
      config: structuredClone(defaultConfig),
      isLoading: false,
      error: null,
    });
    appCommandStore(agentModelCatalogStore).setState({
      claudeModels: defaultClaudeModels,
      codexModels: defaultCodexModels,
      cursorModels: [],
      grokModels: [],
      piModels: [],
    });
    invokeMock.mockReset();
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve(null);
      }
      return Promise.resolve(undefined);
    });
    mockReadImage.mockReset();
    putImageData.mockReset();
    toastSuccessMock.mockReset();
    toastErrorMock.mockReset();
    mockReadImage.mockImplementation(() => Promise.reject(new Error("no image")));
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,QUJD") as typeof HTMLCanvasElement.prototype.toDataURL;
  });

  afterEach(() => {
    cleanup();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
  });

  const tiers = (global: unknown, repository?: unknown) => ({ global, repository }) as never;

  test("uses app-level defaults when no repo config provided", () => {
    const result = resolveAgentDefaults(
      tiers({
        defaultAgent: "claude",
        platforms: {
          claude: { mode: "native" },
          opencode: { mode: "terminal" },
          codex: { mode: "native" },
        },
      }),
    );
    expect(result.defaultAgent).toBe("claude");
    expect(result.claudeMode).toBe("native");
    expect(result.opencodeMode).toBe("terminal");
    expect(result.codexMode).toBe("native");
  });

  test("disables container creation and falls back to a local worktree without Docker", async () => {
    const onCreate = mock(async (_options: ClaudeOptions) => {});
    renderInAppCommandScope(
      <DockerAvailabilityProvider available={false}>
        <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />
      </DockerAvailabilityProvider>,
    );

    const container = screen.getByRole("button", { name: /Containerized/ });
    expect((container as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Containers unavailable while Docker stopped")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0].environmentType).toBe("local");
  });

  test("falls back to a local worktree when Docker stops while the dialog is open", async () => {
    const onCreate = mock(async (_options: ClaudeOptions) => {});
    const dialog = <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />;
    const view = renderInAppCommandScope(
      <DockerAvailabilityProvider available>{dialog}</DockerAvailabilityProvider>,
    );

    expect(
      (screen.getByRole("button", { name: /Containerized/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
    view.rerender(
      <DockerAvailabilityProvider available={false}>{dialog}</DockerAvailabilityProvider>,
    );

    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: /Containerized/ }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0].environmentType).toBe("local");
  });

  test("does not force a local submission when the project has no local checkout", () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <DockerAvailabilityProvider available={false}>
        <CreateEnvironmentDialog
          open
          onOpenChange={() => {}}
          onCreate={onCreate}
          localEnvironmentAvailable={false}
        />
      </DockerAvailabilityProvider>,
    );

    expect(
      (screen.getByRole("button", { name: /Containerized/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: /Local/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("Containers unavailable while Docker stopped")).toBeTruthy();
    expect(screen.getByText("Unavailable without a local project checkout")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Create environment" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    expect(onCreate).not.toHaveBeenCalled();
  });

  test("uses app-level defaults when the repository overrides nothing", () => {
    const result = resolveAgentDefaults(
      tiers(
        {
          defaultAgent: "opencode",
          platforms: {
            claude: { mode: "terminal" },
            opencode: { mode: "native" },
            codex: { mode: "terminal" },
          },
        },
        {},
      ),
    );
    expect(result.defaultAgent).toBe("opencode");
    expect(result.claudeMode).toBe("terminal");
    expect(result.opencodeMode).toBe("native");
    expect(result.codexMode).toBe("terminal");
  });

  test("a repository default agent overrides the app one", () => {
    const result = resolveAgentDefaults(
      tiers({ defaultAgent: "claude" }, { defaultAgent: "opencode" }),
    );
    expect(result.defaultAgent).toBe("opencode");
  });

  test("a repository mode overrides only its own platform", () => {
    // The repository used to carry one `agentStyle` that moved Claude, Codex
    // and OpenCode together, so choosing Native for Claude silently moved the
    // other two. Each platform now has its own column.
    const result = resolveAgentDefaults(
      tiers(
        {
          defaultAgent: "claude",
          platforms: {
            claude: { mode: "terminal" },
            opencode: { mode: "terminal" },
            codex: { mode: "native" },
          },
        },
        { platforms: { claude: { mode: "native" } } },
      ),
    );
    expect(result.claudeMode).toBe("native");
    expect(result.opencodeMode).toBe("terminal");
    expect(result.codexMode).toBe("native");
  });

  test("falls back to the shipped defaults when no tier decides", () => {
    const result = resolveAgentDefaults(tiers(undefined));
    expect(result.defaultAgent).toBe("claude");
    expect(result.claudeMode).toBe("native");
    expect(result.opencodeMode).toBe("terminal");
    // Codex ships terminal; only Claude ships native.
    expect(result.codexMode).toBe("terminal");
  });

  test("a repository mode does not affect which agent is default", () => {
    const result = resolveAgentDefaults(
      tiers({ defaultAgent: "claude" }, { platforms: { claude: { mode: "terminal" } } }),
    );
    expect(result.defaultAgent).toBe("claude");
    expect(result.claudeMode).toBe("terminal");
  });

  test("a repository default agent does not affect mode resolution", () => {
    const result = resolveAgentDefaults(
      tiers(
        {
          defaultAgent: "claude",
          platforms: {
            claude: { mode: "native" },
            opencode: { mode: "native" },
            codex: { mode: "terminal" },
          },
        },
        { defaultAgent: "opencode" },
      ),
    );
    expect(result.defaultAgent).toBe("opencode");
    expect(result.claudeMode).toBe("native");
    expect(result.opencodeMode).toBe("native");
    expect(result.codexMode).toBe("terminal");
  });

  test("shows the project name in the title and presents the compact agent controls in order", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        projectName="Orkestrator"
      />,
    );

    expect(
      screen.getByRole("heading", {
        name: "Create Ork (environment) - Orkestrator",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "Default Agent" }) === null).toBe(true);
    expect(screen.queryByRole("combobox", { name: "Reasoning effort" }) === null).toBe(true);
    expect(getAgentModelPicker()).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Use TUI" }) === null).toBe(true);
    expect(
      (screen.getByRole("checkbox", { name: "Launch agent" }) as HTMLButtonElement).getAttribute(
        "data-state",
      ),
    ).toBe("checked");
  });

  test("starts on the prompt tab and preserves values while moving between mobile sections", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Prompt",
      "Setup",
      "Agent",
      "Access",
      "Ports",
    ]);

    const promptTab = screen.getByRole("tab", { name: "Prompt" });
    const setupTab = screen.getByRole("tab", { name: "Setup" });
    expect(promptTab.getAttribute("aria-selected")).toBe("true");
    expect(
      screen
        .getByLabelText(/Initial prompt/i)
        .closest('[role="tabpanel"]')
        ?.getAttribute("data-state"),
    ).toBe("active");

    fireEvent.mouseDown(setupTab, { button: 0, ctrlKey: false });
    expect(setupTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.change(screen.getByLabelText(/Environment name/i), {
      target: { value: "mobile-tabs" },
    });

    fireEvent.mouseDown(promptTab, { button: 0, ctrlKey: false });
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Keep this task" },
    });
    fireEvent.mouseDown(setupTab, { button: 0, ctrlKey: false });

    expect((screen.getByLabelText(/Environment name/i) as HTMLInputElement).value).toBe(
      "mobile-tabs",
    );
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
      "Keep this task",
    );
  });

  test("sets every mobile panel's animation direction from section order", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );

    const panels = {
      Prompt: screen.getByLabelText(/Initial prompt/i).closest('[role="tabpanel"]'),
      Setup: screen.getByLabelText(/Environment name/i).closest('[role="tabpanel"]'),
      Agent: screen.getByRole("checkbox", { name: "Launch agent" }).closest('[role="tabpanel"]'),
      Access: screen.getByRole("button", { name: "Restricted" }).closest('[role="tabpanel"]'),
      Ports: screen
        .getByRole("button", { name: /Port configuration/ })
        .closest('[role="tabpanel"]'),
    };

    for (const panel of Object.values(panels)) {
      expect(panel?.classList.contains("create-environment-mobile-tab-panel")).toBe(true);
      expect(panel?.getAttribute("data-mobile-transition")).toBeNull();
    }

    for (const tabName of ["Setup", "Agent", "Access", "Ports"] as const) {
      fireEvent.mouseDown(screen.getByRole("tab", { name: tabName }), {
        button: 0,
        ctrlKey: false,
      });
      expect(panels[tabName]?.getAttribute("data-mobile-transition")).toBe("forward");
    }

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Setup" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(panels.Setup?.getAttribute("data-mobile-transition")).toBe("backward");

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Prompt" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(panels.Prompt?.getAttribute("data-mobile-transition")).toBe("backward");
  });

  test("hides container-only mobile tabs when local setup is selected", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Setup" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("button", { name: /Local/ }));

    expect(screen.queryByRole("tab", { name: "Access" }) === null).toBe(true);
    expect(screen.queryByRole("tab", { name: "Ports" }) === null).toBe(true);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Prompt",
      "Setup",
      "Agent",
    ]);
  });

  test.each(["Access", "Ports"])(
    "returns to Setup when the active %s tab becomes unavailable",
    async (tabName) => {
      renderInAppCommandScope(
        <CreateEnvironmentDialog
          open={true}
          onOpenChange={() => {}}
          onCreate={mock(async () => {})}
        />,
      );

      fireEvent.mouseDown(screen.getByRole("tab", { name: tabName }), {
        button: 0,
        ctrlKey: false,
      });
      expect(screen.getByRole("tab", { name: tabName }).getAttribute("aria-selected")).toBe("true");

      fireEvent.click(screen.getByRole("button", { name: /Local/ }));

      await waitFor(() => {
        expect(screen.getByRole("tab", { name: "Setup" }).getAttribute("aria-selected")).toBe(
          "true",
        );
      });
      expect(
        screen
          .getByLabelText(/Environment name/i)
          .closest('[role="tabpanel"]')
          ?.getAttribute("data-mobile-transition"),
      ).toBe("backward");
      expect(screen.queryByRole("tab", { name: tabName }) === null).toBe(true);
    },
  );

  test("moves from Prompt to Agent when launching an agent is disabled", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );

    expect(screen.getByRole("tab", { name: "Prompt" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: "Launch agent" }));

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Agent" }).getAttribute("aria-selected")).toBe("true");
    });
    expect(
      screen
        .getByRole("checkbox", { name: "Launch agent" })
        .closest('[role="tabpanel"]')
        ?.getAttribute("data-mobile-transition"),
    ).toBe("forward");
    expect(screen.getByRole("tab", { name: "Prompt" }).hasAttribute("disabled")).toBe(true);
  });

  test("resets the selected mobile section when the dialog reopens", async () => {
    const props = {
      onOpenChange: () => {},
      onCreate: mock(async () => {}),
    };
    const { rerender } = renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} {...props} />,
    );

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Setup" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(screen.getByRole("tab", { name: "Setup" }).getAttribute("aria-selected")).toBe("true");
    expect(
      screen
        .getByLabelText(/Environment name/i)
        .closest('[role="tabpanel"]')
        ?.getAttribute("data-mobile-transition"),
    ).toBe("forward");

    rerender(<CreateEnvironmentDialog open={false} {...props} />);
    rerender(<CreateEnvironmentDialog open={true} {...props} />);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Prompt" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });
    expect(
      screen
        .getByLabelText(/Initial prompt/i)
        .closest('[role="tabpanel"]')
        ?.getAttribute("data-mobile-transition") === null,
    ).toBe(true);
  });

  test("clears the delayed prompt autofocus when the dialog unmounts", async () => {
    const { unmount } = renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    const focus = mock(() => {});
    prompt.focus = focus;

    unmount();
    await new Promise((resolve) => setTimeout(resolve, 75));

    expect(focus).not.toHaveBeenCalled();
  });

  test("saves a trimmed draft on cancel, resets other fields, and restores the draft", async () => {
    const projectId = "draft-cancel-project";
    const onOpenChange = mock(() => {});
    const onCreate = mock(async () => {});
    const props = {
      onOpenChange,
      onCreate,
      projectId,
    };
    const { unmount } = renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);

    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "  Keep this draft  " },
    });
    fireEvent.change(screen.getByLabelText(/Environment name/i), {
      target: { value: "discard-this-name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Restricted" }));
    fireEvent.click(screen.getByRole("button", { name: /Local/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Launch agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect((screen.getByLabelText(/Environment name/i) as HTMLInputElement).value).toBe("");

    unmount();
    renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
    await waitFor(() => {
      expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
        "Keep this draft",
      );
    });
    expect((screen.getByLabelText(/Environment name/i) as HTMLInputElement).value).toBe("");
    expect(
      screen.getByRole("checkbox", { name: "Launch agent" }).getAttribute("aria-checked"),
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentType: "containerized",
          environmentName: "",
          launchAgent: true,
          networkAccessMode: "full",
        }),
      );
    });
  });

  test("deletes a saved draft when the prompt is cleared before cancel", async () => {
    const projectId = "draft-cleared-on-cancel-project";
    const props = {
      onOpenChange: () => {},
      onCreate: mock(async () => {}),
      projectId,
    };
    const firstRender = renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Remove this draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    firstRender.unmount();

    const secondRender = renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} {...props} />,
    );
    await waitFor(() => {
      expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
        "Remove this draft",
      );
    });
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    secondRender.unmount();

    renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe("");
  });

  test("clears a saved draft after successful environment creation", async () => {
    const projectId = "draft-success-project";
    const props = {
      onOpenChange: mock(() => {}),
      onCreate: mock(async () => {}),
      projectId,
    };
    const firstRender = renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Saved until creation" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    firstRender.unmount();

    const secondRender = renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} {...props} />,
    );
    await waitFor(() => {
      expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
        "Saved until creation",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(props.onCreate).toHaveBeenCalled());
    secondRender.unmount();

    renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe("");
  });

  for (const succeeded of [true, false]) {
    test(`a background create ${succeeded ? "clears" : "keeps"} the prompt draft when it ${succeeded ? "succeeds" : "fails"} (ui-performance 2006, FB-6)`, async () => {
      const projectId = `draft-background-${succeeded}`;
      let settle!: (created: boolean) => void;
      const settled = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      const onOpenChange = mock((_open: boolean) => {});
      const props = {
        onOpenChange,
        onCreate: mock(async () => ({ start: () => settled })),
        projectId,
      };
      const first = renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
      fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
        target: { value: "Build the report" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
      // The form closes before the create has answered.
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      first.unmount();

      // Still in flight: the draft is the user's until the create succeeds.
      const second = renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
      await waitFor(() =>
        expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
          "Build the report",
        ),
      );
      second.unmount();

      await act(async () => {
        settle(succeeded);
        await settled;
      });
      renderInAppCommandScope(<CreateEnvironmentDialog open={true} {...props} />);
      await waitFor(() =>
        expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
          succeeded ? "" : "Build the report",
        ),
      );
    });
  }

  test("submits the selected restricted network mode", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Restricted" }));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ networkAccessMode: "restricted" }),
      );
    });
  });

  test("submits only on Cmd/Ctrl+Enter in the prompt", async () => {
    for (const modifier of ["metaKey", "ctrlKey"] as const) {
      const onCreate = mock(async () => {});
      const view = renderInAppCommandScope(
        <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
      );
      const prompt = screen.getByLabelText(/Initial prompt/i);
      for (const keys of [{}, { shiftKey: true }, { altKey: true }]) {
        fireEvent.keyDown(prompt, { key: "Enter", ...keys });
      }
      expect(onCreate).not.toHaveBeenCalled();
      fireEvent.keyDown(prompt, { key: "Enter", [modifier]: true });
      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      view.unmount();
    }
  });

  test("disables form actions and controls while environment creation is loading", () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={onCreate}
        isLoading={true}
      />,
    );

    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: "Create environment" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /Containerized/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("checkbox", { name: "Launch agent" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", metaKey: true });
    expect(onCreate).not.toHaveBeenCalled();
  });

  test("submits the configured Codex mode alongside the prompt", async () => {
    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              opencode: { model: "opencode/grok-code", mode: "terminal" },
              codex: { model: "gpt-5.3-codex", reasoningEffort: "medium", mode: "native" },
              claude: { mode: "terminal" },
            },
          },
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
        },
        repositories: {},
      },
      isLoading: false,
      error: null,
    });

    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await selectAgentPlatform("Codex");
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Review the migration plan" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          codexMode: "native",
          initialPrompt: "Review the migration plan",
        }),
      );
    });
  });

  test("submits the selected model and reasoning effort", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await selectAgentPlatform("Codex");
    await selectAgentModel(/GPT-6-Luna/);
    await selectReasoning("High");
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "gpt-6-luna",
          reasoningEffort: "high",
        }),
      );
    });
  });

  test("starts a new project's environment on the configured New projects default", async () => {
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-a",
          name: "Codex A",
          description: "First",
          reasoningEfforts: ["medium", "high"],
        },
        {
          id: "codex-b",
          name: "Codex B",
          description: "Second",
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    // Deliberately different from the New projects default, so the assertion
    // distinguishes the two rather than passing on the app default agent.
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "claude" };
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-a" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, reasoningEffort: "medium" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      actionDefaults: {
        newProject: { platform: "codex", model: "codex-b", reasoningEffort: "high" },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Codex B"));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "codex-b",
          reasoningEffort: "high",
        }),
      ),
    );
  });

  test("takes agent, model, and reasoning from New projects defaults, not the last agent used", async () => {
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-a",
          name: "Codex A",
          description: "First",
          reasoningEfforts: ["medium", "high"],
        },
        {
          id: "codex-b",
          name: "Codex B",
          description: "Second",
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "claude" };
    config.global.enabledAgentPlatforms = ["claude", "codex", "pi"];
    config.global.agentSettings = {
      ...config.global.agentSettings,
      actionDefaults: {
        newProject: { platform: "codex", model: "codex-b", reasoningEffort: "high" },
      },
    };
    config.repositories["project-1"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      // Legacy state from an earlier create must not override Settings.
      lastEnvironmentAgentSelection: {
        platform: "pi",
        mode: "native",
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={onCreate}
      />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Codex B"));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "codex-b",
          reasoningEffort: "high",
        }),
      ),
    );
  });

  // The agent/model/reasoning case above deliberately parks the legacy platform
  // somewhere the dialog never renders, so it cannot see a mode regression. This
  // one puts the legacy platform in the selected column with the *opposite* mode
  // to Settings, which is the only arrangement where a reinstated
  // `withRememberedMode` would still be observable.
  test("takes the mode from Settings even when legacy state names the selected platform", async () => {
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, mode: "terminal" },
      },
      actionDefaults: { newProject: { platform: "codex" } },
    };
    config.repositories["project-1"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      lastEnvironmentAgentSelection: { platform: "codex", mode: "native" },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={onCreate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "codex", codexMode: "terminal" }),
      ),
    );
  });

  test("uses a repository New projects action default before the app default", async () => {
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [{ id: "repo-codex", name: "Repo Codex", reasoningEfforts: ["high"] }],
    });
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    config.global.agentSettings = {
      defaultAgent: "claude",
      actionDefaults: { newProject: { platform: "claude" } },
    };
    config.repositories["project-1"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        actionDefaults: {
          newProject: { platform: "codex", model: "repo-codex", reasoningEffort: "high" },
        },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={onCreate}
      />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Repo Codex"));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "repo-codex",
          reasoningEffort: "high",
        }),
      ),
    );
  });

  test("ignores a New projects default whose platform is no longer enabled", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "claude" };
    config.global.enabledAgentPlatforms = ["claude"];
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        claude: { ...config.global.agentSettings?.platforms?.claude, model: "claude-sonnet-5" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      actionDefaults: {
        newProject: { platform: "codex", model: "codex-b", reasoningEffort: "high" },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    // The default is dropped whole rather than contributing its model, so the
    // dialog opens on the app default agent and that agent's configured model.
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "claude",
          model: "sonnet",
        }),
      ),
    );
  });

  test("offers the durable Cursor catalogue when creating a new environment", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      defaultAgent: "cursor",
      platforms: {
        ...config.global.agentSettings?.platforms,
        cursor: { mode: "terminal" },
      },
    };
    config.global.enabledAgentPlatforms = ["cursor"];
    appCommandStore(configStore).setState({ config });
    appCommandStore(agentModelCatalogStore)
      .getState()
      .setAcpModels([
        {
          platform: "cursor",
          id: "grok-4.6",
          label: "Cursor Grok 4.6",
          providerLabel: "Cursor",
          reasoning: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
        {
          platform: "cursor",
          id: "composer-2.5",
          label: "Composer 2.5",
          providerLabel: "Cursor",
        },
      ]);
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Cursor Grok 4.6"));
    openAgentModelPicker();
    expect(screen.getByRole("menuitemradio", { name: /Cursor Grok 4\.6/ })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: /Composer 2\.5/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "cursor",
          model: "grok-4.6",
          reasoningEffort: "high",
        }),
      );
    });
  });

  test("seeds the Pi catalogue before creating the first environment", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      defaultAgent: "pi",
      platforms: {
        ...config.global.agentSettings?.platforms,
        pi: { mode: "native" },
      },
    };
    config.global.enabledAgentPlatforms = ["pi"];
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "ensure_host_pi_model_catalog") {
        return Promise.resolve([
          {
            platform: "pi",
            id: "openai-codex/gpt-6.1-sol",
            label: "GPT-5.4",
            providerLabel: "OpenAI Codex",
            reasoning: [{ id: "high", label: "High" }],
            defaultReasoningId: "high",
            supportsSpeed: false,
            supportsMode: false,
          },
        ]);
      }
      if (command === "get_opencode_model_catalog_cache") return Promise.resolve(null);
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(([command]) => command === "ensure_host_pi_model_catalog"),
      ).toBe(true),
    );
    // No model is marked as the default, so the choice is left to Pi's own
    // resolution rather than the catalogue's first row.
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Pi default"));
    expect(
      appCommandStore(agentModelCatalogStore)
        .getState()
        .piModels.map((model) => model.id),
    ).toEqual(["openai-codex/gpt-6.1-sol"]);
    // Seeding spawns a real bridge on the backend, so one attempt per opening
    // is the budget: a re-render must not buy another.
    expect(
      invokeMock.mock.calls.filter(([command]) => command === "ensure_host_pi_model_catalog"),
    ).toHaveLength(1);
  });

  test("does not seed the Pi catalogue when Pi is not an enabled platform", async () => {
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") return Promise.resolve(null);
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );

    await waitFor(() => expect(getAgentModelPicker()).toBeTruthy());
    // Seeding spawns a real bridge, so a platform the user has turned off must
    // not pay for it every time the dialog opens.
    expect(
      invokeMock.mock.calls.some(([command]) => command === "ensure_host_pi_model_catalog"),
    ).toBe(false);
  });

  test("retries the Pi seed the next time the dialog is opened", async () => {
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["pi"];
    appCommandStore(configStore).setState({ config });
    // A failed probe leaves the picker on its fallback rather than breaking the
    // dialog, and the attempt is not held against the next opening.
    const logs = captureLogs();
    try {
      invokeMock.mockImplementation((command: string) => {
        if (command === "ensure_host_pi_model_catalog") {
          return Promise.reject(new Error("pi bridge entrypoint not found"));
        }
        if (command === "get_opencode_model_catalog_cache") return Promise.resolve(null);
        return Promise.resolve(undefined);
      });

      const { rerender } = renderInAppCommandScope(
        <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
      );

      await waitFor(() =>
        expect(
          invokeMock.mock.calls.filter(([command]) => command === "ensure_host_pi_model_catalog"),
        ).toHaveLength(1),
      );
      expect(appCommandStore(agentModelCatalogStore).getState().piModels).toEqual([]);

      rerender(
        <CreateEnvironmentDialog
          open={false}
          onOpenChange={() => {}}
          onCreate={mock(async () => {})}
        />,
      );
      rerender(
        <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
      );

      await waitFor(() =>
        expect(
          invokeMock.mock.calls.filter(([command]) => command === "ensure_host_pi_model_catalog"),
        ).toHaveLength(2),
      );
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.environment",
          event: "models.pi-seed-failed",
          fields: expect.objectContaining({
            error: expect.objectContaining({ message: "pi bridge entrypoint not found" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }
  });

  test("keeps a still-supported effort when switching models within one agent", async () => {
    // The cross-agent branch re-derives the effort from the target agent's
    // defaults. The same-agent branch must instead keep what the user chose,
    // which only shows up when the new model still supports it.
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-a",
          name: "Codex A",
          description: "First",
          reasoningEfforts: ["medium", "high"],
        },
        {
          id: "codex-b",
          name: "Codex B",
          description: "Second",
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "codex" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-a" },
      },
    };
    // Deliberately different from the effort the user picks below, so falling
    // back to the agent's configured default is distinguishable from keeping
    // the user's choice.
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, reasoningEffort: "medium" },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    expect(getAgentModelPicker().textContent).toContain("Codex A");
    expect(getAgentModelPicker().textContent).toContain("Medium");

    await selectReasoning("High");
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("High"));

    await selectAgentModel(/Codex B/);

    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("Codex B");
      expect(getAgentModelPicker().textContent).toContain("High");
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "codex-b",
          reasoningEffort: "high",
        }),
      );
    });
  });

  test("keeps the chosen model when the already-selected agent is picked again", async () => {
    // Selecting a platform resets that agent's model to its configured default.
    // Re-selecting the agent already in use is not a change and must not throw
    // away a model the user picked after opening the dialog.
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-a",
          name: "Codex A",
          description: "First",
          reasoningEfforts: [],
        },
        {
          id: "codex-b",
          name: "Codex B",
          description: "Second",
          reasoningEfforts: [],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "codex" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-a" },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await selectAgentModel(/Codex B/);
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Codex B"));

    await selectAgentPlatform("Codex");

    expect(getAgentModelPicker().textContent).toContain("Codex B");
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "codex", model: "codex-b" }),
      );
    });
  });

  test("submits the synthetic OpenCode default as no explicit model", async () => {
    // With no cached OpenCode catalog the model select only offers the
    // synthetic `{ id: "default" }` placeholder. Submitting that id would pin a
    // model no OpenCode server knows and — because a one-shot launch option is
    // treated as authoritative downstream — suppress the user's own saved
    // OpenCode preferences. It has to submit as "no explicit choice".
    // No configured default either, so nothing real gets injected into the
    // catalog and the placeholder is genuinely all there is.
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await selectAgentPlatform("OpenCode");
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "opencode", model: undefined }),
      );
    });
  });

  test("keeps Claude's real 'default' model id, which is not a placeholder", async () => {
    // The mirror of the test above: `CLAUDE_FALLBACK_MODELS` genuinely contains
    // an id of "default", so it must keep flowing through untouched.
    appCommandStore(agentModelCatalogStore).setState({ claudeModels: [] });
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await selectAgentPlatform("Claude");
    await selectAgentModel(/Default \(recommended\)/);
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "claude", model: "default" }),
      );
    });
  });

  test("submits an unset reasoning effort as undefined", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    await selectAgentPlatform("Codex");
    await selectReasoning("Default");
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "codex", reasoningEffort: undefined }),
      );
    });
  });

  test("omits reasoning choices when the selected model supports none", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );

    await selectAgentPlatform("OpenCode");
    expect(getAgentModelPicker().hasAttribute("disabled")).toBe(false);
    openAgentModelPicker();
    expect(screen.queryByRole("group", { name: "Reasoning" }) === null).toBe(true);
    expect(screen.getByPlaceholderText("Search models...")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(getAgentModelPicker().getAttribute("aria-expanded")).toBe("false"));
  });

  test("honors project mode defaults in the submission", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "claude" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        claude: { ...config.global.agentSettings?.platforms?.claude, mode: "terminal" },
      },
    };
    config.repositories["project-mode"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: { platforms: { claude: { mode: "native" } } },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="project-mode"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ agentType: "claude", claudeMode: "native" }),
      ),
    );
  });

  test("falls back to the global Codex effort when the project has no override", async () => {
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-preferred",
          name: "Codex Preferred",
          description: "Preferred",
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "codex" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-preferred" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, reasoningEffort: "high" },
      },
    };
    config.repositories["project-codex"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: { defaultAgent: "codex", platforms: { codex: { model: "codex-preferred" } } },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="project-codex"
      />,
    );

    expect(getAgentModelPicker().textContent).toContain("High");
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "codex-preferred",
          reasoningEffort: "high",
        }),
      ),
    );
  });

  test("prefers a project effort and drops an unsupported configured effort", async () => {
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-medium-only",
          name: "Codex Medium",
          description: "Medium only",
          reasoningEfforts: ["medium"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "codex" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-medium-only" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, reasoningEffort: "high" },
      },
    };
    config.repositories["project-codex"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        defaultAgent: "codex",
        platforms: { codex: { model: "codex-medium-only", reasoningEffort: "medium" } },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    const { unmount } = renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="project-codex"
      />,
    );
    expect(getAgentModelPicker().textContent).toContain("Medium");

    unmount();
    // "high" is not in this model's catalogue, so the picker must drop it
    // rather than showing an effort the model cannot accept.
    config.repositories["project-codex"]!.agentSettings = {
      ...config.repositories["project-codex"]!.agentSettings,
      platforms: { codex: { model: "codex-medium-only", reasoningEffort: "high" } },
    };
    appCommandStore(configStore).setState({ config: structuredClone(config) });
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="project-codex"
      />,
    );
    expect(getAgentModelPicker().textContent).toContain("Default");
  });

  test("offers cached OpenCode models and a configured project variant", async () => {
    mockOpenCodeCatalogCache("project-opencode", [
      {
        id: "provider/model-a",
        name: "Model A",
        provider: "Provider",
        variants: ["fast"],
      },
      {
        id: "provider/model-b",
        name: "Model B",
        provider: "Provider",
        variants: ["deep"],
      },
    ]);
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: {
          ...config.global.agentSettings?.platforms?.opencode,
          model: "provider/model-a",
        },
      },
    };
    config.repositories["project-opencode"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        defaultAgent: "opencode",
        platforms: { opencode: { model: "provider/model-b", reasoningEffort: "deep" } },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="project-opencode"
      />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Model B"));
    expect(getAgentModelPicker().textContent).toContain("Deep");
    fireEvent.pointerDown(getAgentModelPicker(), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("button", { name: "opencode models" }));
    expect(await screen.findByRole("menuitemradio", { name: /Model A/ })).toBeTruthy();
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Model B/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "opencode",
          model: "provider/model-b",
          reasoningEffort: "deep",
        }),
      ),
    );
  });

  test("loads the project-scoped durable OpenCode catalog, switches models, resets an incompatible effort, and submits", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    config.repositories["durable-project"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        defaultAgent: "opencode",
        platforms: { opencode: { model: "provider/model-a", reasoningEffort: "fast" } },
      },
    };
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === "get_opencode_model_catalog_cache") {
        expect(args).toEqual({ projectId: "durable-project" });
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "durable-project",
          catalogVersion: "catalog-v1",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            {
              id: "provider/model-a",
              name: "Durable Model A",
              provider: "Provider",
              variants: ["fast"],
            },
            {
              id: "provider/model-b",
              name: "Durable Model B",
              provider: "Provider",
              variants: ["deep"],
            },
          ],
        });
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="durable-project"
      />,
    );

    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("Durable Model A");
      expect(getAgentModelPicker().textContent).toContain("Fast");
    });

    fireEvent.pointerDown(getAgentModelPicker(), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("button", { name: "opencode models" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Durable Model B/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(getAgentModelPicker().textContent).toContain("Durable Model B");
    expect(getAgentModelPicker().textContent).toContain("Default");

    await selectReasoning("Deep");
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "opencode",
          model: "provider/model-b",
          reasoningEffort: "deep",
        }),
      );
    });
  });

  test("shows Orkestrator-owned OpenCode favorites in their configured order", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    config.global.favoriteModels = [
      { platform: "opencode", modelId: "provider/model-b" },
      { platform: "opencode", modelId: "provider/model-a" },
    ];
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "favorite-project",
          catalogVersion: "catalog-v1",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            { id: "provider/model-a", name: "Model A", provider: "Provider" },
            { id: "provider/model-b", name: "Model B", provider: "Provider" },
            { id: "provider/model-c", name: "Model C", provider: "Provider" },
          ],
        });
      }
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        projectId="favorite-project"
      />,
    );
    await selectAgentPlatform("OpenCode");
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Model A"));
    fireEvent.pointerDown(getAgentModelPicker(), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Favorite models" }));

    const options = await screen.findAllByRole("menuitemradio");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("Model B");
    expect(options[1]?.textContent).toContain("Model A");
  });

  test("preserves the target agent effort when selecting a cross-platform favorite", async () => {
    mockOpenCodeCatalogCache("cross-platform", [
      {
        id: "provider/source",
        name: "OpenCode Source",
        provider: "Provider",
        variants: ["deep"],
      },
    ]);
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-favorite",
          name: "Codex Favorite",
          description: "Favorite",
          reasoningEfforts: ["high"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: "provider/source" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-favorite" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, reasoningEffort: "high" },
      },
    };
    config.global.favoriteModels = [{ platform: "codex", modelId: "codex-favorite" }];
    config.repositories["cross-platform"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        defaultAgent: "opencode",
        platforms: { opencode: { model: "provider/source", reasoningEffort: "deep" } },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="cross-platform"
      />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("OpenCode Source"));
    expect(getAgentModelPicker().textContent).toContain("Deep");
    openAgentModelPicker();
    fireEvent.click(screen.getByRole("button", { name: "Favorite models" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Codex Favorite/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("Codex Favorite");
      expect(getAgentModelPicker().textContent).toContain("High");
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          agentType: "codex",
          model: "codex-favorite",
          reasoningEffort: "high",
        }),
      );
    });
  });

  test("does not read an unscoped durable catalog without a project id", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    await selectAgentPlatform("OpenCode");
    expect(invokeMock).not.toHaveBeenCalledWith("get_opencode_model_preferences");
    expect(invokeMock).not.toHaveBeenCalledWith(
      "get_opencode_model_catalog_cache",
      expect.anything(),
    );
  });

  test("ignores a late cache response after the project changes", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });
    const projectA = deferred<Record<string, unknown>>();
    invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === "get_opencode_model_catalog_cache") {
        if (args?.projectId === "project-a") return projectA.promise;
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "project-b",
          catalogVersion: "b",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            {
              id: "provider/model-b",
              name: "Project B Model",
              provider: "Provider",
            },
          ],
        });
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });
    const props = {
      open: true,
      onOpenChange: () => {},
      onCreate: mock(async () => {}),
    };
    const { rerender } = renderInAppCommandScope(
      <CreateEnvironmentDialog {...props} projectId="project-a" />,
    );
    await selectAgentPlatform("OpenCode");
    rerender(<CreateEnvironmentDialog {...props} projectId="project-b" />);
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Project B Model"));

    await act(async () => {
      projectA.resolve({
        schemaVersion: 2,
        projectId: "project-a",
        catalogVersion: "a",
        updatedAt: "2026-07-27T12:00:00.000Z",
        models: [
          {
            id: "provider/model-a",
            name: "Project A Model",
            provider: "Provider",
          },
        ],
      });
      await projectA.promise;
    });
    expect(getAgentModelPicker().textContent).toContain("Project B Model");
  });

  test("clears a previous durable catalog when a repeated open returns empty", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });
    let cacheRead = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") {
        cacheRead += 1;
        return Promise.resolve(
          cacheRead === 1
            ? {
                schemaVersion: 2,
                projectId: "repeat-project",
                catalogVersion: "first",
                updatedAt: "2026-07-27T12:00:00.000Z",
                models: [
                  {
                    id: "provider/old-model",
                    name: "Old Cached Model",
                    provider: "Provider",
                  },
                ],
              }
            : null,
        );
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });
    const props = {
      onOpenChange: () => {},
      onCreate: mock(async () => {}),
      projectId: "repeat-project",
    };
    const { rerender } = renderInAppCommandScope(<CreateEnvironmentDialog open {...props} />);
    await selectAgentPlatform("OpenCode");
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Old Cached Model"));

    rerender(<CreateEnvironmentDialog open={false} {...props} />);
    rerender(<CreateEnvironmentDialog open {...props} />);
    await waitFor(() =>
      expect(getAgentModelPicker().textContent).not.toContain("Old Cached Model"),
    );
  });

  test.each([
    {
      name: "rejected",
      cacheResult: () => Promise.reject(new Error("cache unavailable")),
    },
    {
      name: "invalid",
      cacheResult: () =>
        Promise.resolve({
          schemaVersion: 2,
          projectId: "another-project",
          models: [
            {
              id: "provider/wrong-project",
              name: "Wrong Project Model",
              provider: "Provider",
            },
          ],
        }),
    },
  ])("keeps durable state empty for a $name cache payload", async ({ cacheResult }) => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") return cacheResult();
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        projectId="current-project"
      />,
    );
    await selectAgentPlatform("OpenCode");
    await waitFor(() =>
      expect(getAgentModelPicker().textContent).not.toContain("Wrong Project Model"),
    );
    expect(invokeMock).toHaveBeenCalledWith("get_opencode_model_catalog_cache", {
      projectId: "current-project",
    });
  });

  test("augments the durable catalog with a missing configured OpenCode model and effort", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    config.repositories["configured-project"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        defaultAgent: "opencode",
        platforms: { opencode: { model: "configured/missing-model", reasoningEffort: "turbo" } },
      },
    };
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "configured-project",
          catalogVersion: "catalog-v1",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            {
              id: "provider/cached-model",
              name: "Cached Model",
              provider: "Provider",
              variants: ["normal"],
            },
          ],
        });
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="configured-project"
      />,
    );
    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("missing-model");
      expect(getAgentModelPicker().textContent).not.toContain("configured/missing-model");
      expect(getAgentModelPicker().textContent).toContain("Turbo");
    });
    openAgentModelPicker();
    const configuredOption = await screen.findByRole("menuitemradio", {
      name: /missing-model/,
    });
    expect(configuredOption).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: /Cached Model/ })).toBeTruthy();
    fireEvent.click(configuredOption);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "configured/missing-model",
          reasoningEffort: "turbo",
        }),
      ),
    );
  });

  test("augments an existing durable OpenCode model with a missing configured effort", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    config.repositories["configured-effort-project"] = {
      defaultBranch: "main",
      prBaseBranch: "main",
      agentSettings: {
        defaultAgent: "opencode",
        platforms: { opencode: { model: "provider/configured-model", reasoningEffort: "turbo" } },
      },
    };
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "configured-effort-project",
          catalogVersion: "catalog-v1",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            {
              id: "provider/configured-model",
              name: "Configured Model",
              provider: "Provider",
              variants: ["normal"],
            },
          ],
        });
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        projectId="configured-effort-project"
      />,
    );

    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("Configured Model");
      expect(getAgentModelPicker().textContent).toContain("Turbo");
    });
  });

  test("keeps the durable catalog usable when loading favorites fails", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "prefs-project",
          catalogVersion: "catalog-v1",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            {
              id: "provider/model-a",
              name: "Durable Model A",
              provider: "Provider",
            },
          ],
        });
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.reject(new Error("preferences unavailable"));
      }
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        projectId="prefs-project"
      />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Durable Model A"));
    openAgentModelPicker();
    // The catalogue still renders; there is simply no Favorites section.
    expect(await screen.findByRole("menuitemradio", { name: /Durable Model A/ })).toBeTruthy();
    expect(screen.queryByText("Favorites") === null).toBe(true);
  });

  test.each([
    { name: "malformed", preferences: { recent: "recent", favorite: [] } },
    { name: "non-object", preferences: "preferences" },
    { name: "null", preferences: null },
  ])("ignores a $name preferences payload", async ({ preferences }) => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: { ...config.global.agentSettings?.platforms?.opencode, model: undefined },
      },
    };
    appCommandStore(configStore).setState({ config });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve({
          schemaVersion: 2,
          projectId: "prefs-project",
          catalogVersion: "catalog-v1",
          updatedAt: "2026-07-27T12:00:00.000Z",
          models: [
            {
              id: "provider/model-a",
              name: "Durable Model A",
              provider: "Provider",
            },
          ],
        });
      }
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve(preferences);
      }
      return Promise.resolve(undefined);
    });

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        projectId="prefs-project"
      />,
    );

    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Durable Model A"));
    openAgentModelPicker();
    expect(await screen.findByRole("menuitemradio", { name: /Durable Model A/ })).toBeTruthy();
    expect(screen.queryByText("Favorites") === null).toBe(true);
  });

  test("keeps a model chosen before the durable catalog arrives", async () => {
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "opencode" };
    // A configured default is a real selectable entry before the cache lands,
    // so the user can pick it while the read is still in flight.
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        opencode: {
          ...config.global.agentSettings?.platforms?.opencode,
          model: "provider/configured",
        },
      },
    };
    appCommandStore(configStore).setState({ config });
    let resolveCache: (value: unknown) => void = () => {};
    const cacheRead = new Promise((resolve) => {
      resolveCache = resolve;
    });
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_catalog_cache") return cacheRead;
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      return Promise.resolve(undefined);
    });
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="race-project"
      />,
    );

    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("configured");
      expect(getAgentModelPicker().textContent).not.toContain("provider/configured");
    });

    await act(async () => {
      resolveCache({
        schemaVersion: 2,
        projectId: "race-project",
        catalogVersion: "catalog-v1",
        updatedAt: "2026-07-27T12:00:00.000Z",
        models: [
          { id: "provider/configured", name: "Configured", provider: "Provider" },
          { id: "provider/other", name: "Other", provider: "Provider" },
        ],
      });
      await cacheRead;
    });

    // Still valid in the arriving catalogue, so the choice survives — now
    // rendered with the catalogue's friendly name rather than the raw id.
    await waitFor(() => expect(getAgentModelPicker().textContent).toContain("Configured"));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: "provider/configured" }),
      ),
    );
  });

  test("resets effort for an incompatible model and reconciles a refreshed catalog", async () => {
    appCommandStore(agentModelCatalogStore).setState({
      codexModels: [
        {
          id: "codex-high",
          name: "Codex High",
          description: "High",
          reasoningEfforts: ["high"],
        },
        {
          id: "codex-low",
          name: "Codex Low",
          description: "Low",
          reasoningEfforts: ["low"],
        },
      ],
    });
    const config = structuredClone(defaultConfig);
    config.global.agentSettings = { ...config.global.agentSettings, defaultAgent: "codex" };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, model: "codex-high" },
      },
    };
    config.global.agentSettings = {
      ...config.global.agentSettings,
      platforms: {
        ...config.global.agentSettings?.platforms,
        codex: { ...config.global.agentSettings?.platforms?.codex, reasoningEffort: "high" },
      },
    };
    appCommandStore(configStore).setState({ config });

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );

    await selectAgentModel(/Codex Low/);
    expect(getAgentModelPicker().textContent).toContain("Default");

    await act(async () => {
      appCommandStore(agentModelCatalogStore).setState({
        codexModels: [
          {
            id: "codex-refreshed",
            name: "Codex Refreshed",
            description: "Refreshed",
            reasoningEfforts: ["medium"],
          },
        ],
      });
    });
    await waitFor(() => {
      expect(getAgentModelPicker().textContent).toContain("Codex Refreshed");
      expect(getAgentModelPicker().textContent).toContain("Default");
    });
  });

  test.each([
    {
      agentLabel: "Claude",
      agentType: "claude",
      selectedMode: "Native",
      expectedField: "claudeMode",
      expectedMode: "native",
    },
    {
      agentLabel: "Claude",
      agentType: "claude",
      selectedMode: "Terminal",
      expectedField: "claudeMode",
      expectedMode: "terminal",
    },
    {
      agentLabel: "OpenCode",
      agentType: "opencode",
      selectedMode: "Native",
      expectedField: "opencodeMode",
      expectedMode: "native",
    },
    {
      agentLabel: "OpenCode",
      agentType: "opencode",
      selectedMode: "Terminal",
      expectedField: "opencodeMode",
      expectedMode: "terminal",
    },
    {
      agentLabel: "Codex",
      agentType: "codex",
      selectedMode: "Native",
      expectedField: "codexMode",
      expectedMode: "native",
    },
  ] as const)(
    // The dialog no longer offers a per-environment mode override, so what it
    // submits is exactly the platform's own Settings column.
    "submits $agentLabel $selectedMode mode from Settings",
    async ({ agentLabel, agentType, expectedField, expectedMode }) => {
      const config = structuredClone(defaultConfig);
      config.global.agentSettings = {
        ...config.global.agentSettings,
        platforms: {
          ...config.global.agentSettings?.platforms,
          [agentType]: {
            ...config.global.agentSettings?.platforms?.[agentType],
            mode: expectedMode,
          },
        },
      };
      appCommandStore(configStore).setState({ config });
      const onCreate = mock(async () => {});
      renderInAppCommandScope(
        <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
      );

      await selectAgentPlatform(agentLabel);
      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

      await waitFor(() => {
        expect(onCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            agentType,
            [expectedField]: expectedMode,
          }),
        );
      });
    },
  );

  test("submits a trimmed environment name without launching an agent", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
    );

    fireEvent.change(screen.getByLabelText(/Environment name/i), {
      target: { value: "  local-review  " },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Launch agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentName: "local-review",
          launchAgent: false,
          initialPrompt: "",
          initialPromptAttachments: [],
        }),
      );
    });
  });

  test("defaults to the project's last created environment type", async () => {
    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              opencode: { model: "opencode/grok-code", mode: "terminal" },
              codex: { model: "gpt-5.3-codex", reasoningEffort: "medium", mode: "native" },
              claude: { mode: "terminal" },
            },
          },
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
        },
        repositories: {
          "project-1": {
            defaultBranch: "main",
            prBaseBranch: "main",
            lastEnvironmentType: "local",
          },
        },
      },
      isLoading: false,
      error: null,
    });

    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={onCreate}
        projectId="project-1"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentType: "local",
        }),
      );
    });
  });

  test("resets environment type to the saved project default when reopened", async () => {
    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              opencode: { model: "opencode/grok-code", mode: "terminal" },
              codex: { model: "gpt-5.3-codex", reasoningEffort: "medium", mode: "native" },
              claude: { mode: "terminal" },
            },
          },
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
        },
        repositories: {
          "project-1": {
            defaultBranch: "main",
            prBaseBranch: "main",
            lastEnvironmentType: "local",
          },
        },
      },
      isLoading: false,
      error: null,
    });

    const onCreate = mock(async () => {});
    const props = {
      onOpenChange: () => {},
      onCreate,
      projectId: "project-1",
    };

    const { rerender } = renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} {...props} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Containerized/ }));

    rerender(<CreateEnvironmentDialog open={false} {...props} />);
    rerender(<CreateEnvironmentDialog open={true} {...props} />);

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentType: "local",
        }),
      );
    });
  });

  test("shows pasted initial prompt image and submits it as an attachment", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));

    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
    );

    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    document.dispatchEvent(pasteEvent);

    await waitFor(() => {
      expect(screen.getByAltText(/initial-prompt-/)).toBeTruthy();
    });
    expect(pasteEvent.defaultPrevented).toBe(true);

    fireEvent.change(prompt, {
      target: { value: "Use this screenshot" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          initialPrompt: "Use this screenshot",
          initialPromptAttachments: [
            expect.objectContaining({
              id: expect.stringMatching(
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
              ),
              base64Data: "QUJD",
              previewUrl: "data:image/png;base64,QUJD",
              name: expect.stringMatching(/^initial-prompt-.*\.png$/),
            }),
          ],
        }),
      );
    });
  });

  test("uses an image supplied by the browser paste event", async () => {
    const pastedFile = new File(["image"], "browser.png", { type: "image/png" });
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );
    screen.getByLabelText(/Initial prompt/i).focus();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => pastedFile }],
        files: [],
      },
    });

    document.dispatchEvent(pasteEvent);

    await waitFor(() => {
      expect(mockReadImage).toHaveBeenCalledWith(pastedFile);
      expect(screen.getByAltText(/initial-prompt-/)).toBeTruthy();
    });
    expect(pasteEvent.defaultPrevented).toBe(true);
  });

  test("resizes a wide initial-prompt image before attaching it", async () => {
    const drawImage = mock(() => {});
    const width = 2001;
    const height = 1;
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => rgbaBuffer(width, height),
      size: async () => ({ width, height }),
    }));
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData,
      drawImage,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );
    screen.getByLabelText(/Initial prompt/i).focus();

    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    await waitFor(() => {
      expect(screen.getByAltText(/initial-prompt-/)).toBeTruthy();
    });
    expect(drawImage).toHaveBeenCalledWith(
      expect.objectContaining({ width: 0, height: 0 }),
      0,
      0,
      2000,
      1,
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("downscales an oversized encoded image before attaching it", async () => {
    const width = 100;
    const height = 100;
    const oversizedDataUrl = `data:image/png;base64,${"A".repeat(12 * 1024 * 1024)}`;
    const drawImage = mock(() => {});
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => rgbaBuffer(width, height),
      size: async () => ({ width, height }),
    }));
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData,
      drawImage,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = function () {
      return this.width === width ? oversizedDataUrl : "data:image/png;base64,QUJD";
    };

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    screen.getByLabelText(/Initial prompt/i).focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    await waitFor(() => expect(screen.getByAltText(/initial-prompt-/)).toBeTruthy());
    expect(drawImage).toHaveBeenCalled();
    expect((screen.getByAltText(/initial-prompt-/) as HTMLImageElement).src).toBe(
      "data:image/png;base64,QUJD",
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("shows an error when an oversized encoded image cannot be reduced", async () => {
    const width = 100;
    const height = 100;
    const oversizedDataUrl = `data:image/png;base64,${"A".repeat(12 * 1024 * 1024)}`;
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => rgbaBuffer(width, height),
      size: async () => ({ width, height }),
    }));
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData,
      drawImage: mock(() => {}),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      oversizedDataUrl) as typeof HTMLCanvasElement.prototype.toDataURL;

    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    screen.getByLabelText(/Initial prompt/i).focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Image too large",
        expect.objectContaining({
          description: expect.stringContaining("could not be resized below the 8MB"),
        }),
      );
    });
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("removes a pasted initial prompt image before submitting", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));

    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
    );

    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();

    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    const removeButton = await screen.findByRole("button", {
      name: /Remove initial-prompt-/,
    });
    fireEvent.click(removeButton);

    await waitFor(() => {
      expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
    });

    fireEvent.change(prompt, {
      target: { value: "Use text only" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          initialPrompt: "Use text only",
          initialPromptAttachments: [],
        }),
      );
    });
  });

  test("rejects encoded images above the attachment size boundary", () => {
    const maxBase64Length = Math.floor((8 * 1024 * 1024 * 4) / 3);

    expect(getEncodedImageSizeError(maxBase64Length)).toBeNull();
    expect(getEncodedImageSizeError(maxBase64Length + 2)).toContain("Maximum is 8MB");
  });

  test("leaves paste untouched when a clipboard image cannot get a canvas context", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    HTMLCanvasElement.prototype.getContext = (() =>
      null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });

    const wasNotCancelled = document.dispatchEvent(pasteEvent);

    await waitFor(() => expect(mockReadImage).toHaveBeenCalled());
    expect(wasNotCancelled).toBe(true);
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
  });

  test("shows an error and leaves paste untouched when clipboard image encoding is empty", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,") as typeof HTMLCanvasElement.prototype.toDataURL;
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });

    const wasNotCancelled = document.dispatchEvent(pasteEvent);

    await waitFor(() => expect(mockReadImage).toHaveBeenCalled());
    expect(wasNotCancelled).toBe(true);
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Image too large",
      expect.objectContaining({
        description: expect.stringContaining("could not be resized below the 8MB"),
      }),
    );
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
  });

  test("lets normal paste continue when the clipboard has no image", async () => {
    const onCreate = mock(async () => {});

    renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} onOpenChange={() => {}} onCreate={onCreate} />,
    );

    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    const wasNotCancelled = document.dispatchEvent(pasteEvent);

    await waitFor(() => {
      expect(mockReadImage).toHaveBeenCalled();
    });
    expect(wasNotCancelled).toBe(true);
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
  });

  test("does not inspect clipboard images when the prompt is unfocused or unavailable", async () => {
    const props = {
      onOpenChange: () => {},
      onCreate: mock(async () => {}),
    };
    const { rerender } = renderInAppCommandScope(
      <CreateEnvironmentDialog open={true} {...props} />,
    );

    screen.getByLabelText(/Environment name/i).focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(mockReadImage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Launch agent" }));
    await waitFor(() => {
      expect(screen.queryByLabelText(/Initial prompt/i) === null).toBe(true);
    });
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(mockReadImage).not.toHaveBeenCalled();

    rerender(<CreateEnvironmentDialog open={false} {...props} />);
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(mockReadImage).not.toHaveBeenCalled();
  });

  test("cancels an in-flight clipboard image when the dialog closes", async () => {
    let resolveImage!: (image: {
      rgba: () => Promise<Uint8Array>;
      size: () => Promise<{ width: number; height: number }>;
    }) => void;
    const rgba = mock(async () => new Uint8Array([255, 0, 0, 255]));
    const size = mock(async () => ({ width: 1, height: 1 }));
    mockReadImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImage = resolve;
        }),
    );
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={onOpenChange}
        onCreate={mock(async () => {})}
      />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    document.dispatchEvent(pasteEvent);
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    resolveImage({ rgba, size });
    await Promise.resolve();
    await Promise.resolve();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(rgba).not.toHaveBeenCalled();
    expect(size).not.toHaveBeenCalled();
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("cancels an in-flight clipboard image when the dialog unmounts", async () => {
    let resolveImage!: (image: {
      rgba: () => Promise<Uint8Array>;
      size: () => Promise<{ width: number; height: number }>;
    }) => void;
    const rgba = mock(async () => new Uint8Array([255, 0, 0, 255]));
    const size = mock(async () => ({ width: 1, height: 1 }));
    mockReadImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveImage = resolve;
        }),
    );
    const { unmount } = renderInAppCommandScope(
      <CreateEnvironmentDialog
        open={true}
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    document.dispatchEvent(pasteEvent);
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    unmount();
    resolveImage({ rgba, size });
    await Promise.resolve();
    await Promise.resolve();

    expect(rgba).not.toHaveBeenCalled();
    expect(size).not.toHaveBeenCalled();
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("cancels an in-flight clipboard image while reading RGBA data", async () => {
    const pendingRgba = deferred<Uint8Array>();
    const rgba = mock(() => pendingRgba.promise);
    const size = mock(async () => ({ width: 1, height: 1 }));
    mockReadImage.mockImplementation(async () => ({ rgba, size }));
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={onOpenChange} onCreate={mock(async () => {})} />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(rgba).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    pendingRgba.resolve(new Uint8Array([255, 0, 0, 255]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(size).not.toHaveBeenCalled();
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("cancels an in-flight clipboard image while reading its dimensions", async () => {
    const pendingSize = deferred<{ width: number; height: number }>();
    const rgba = mock(async () => new Uint8Array([255, 0, 0, 255]));
    const size = mock(() => pendingSize.promise);
    mockReadImage.mockImplementation(async () => ({ rgba, size }));
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={onOpenChange} onCreate={mock(async () => {})} />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(size).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    pendingSize.resolve({ width: 1, height: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
    expect(putImageData).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("cancels an in-flight clipboard image when focus leaves the prompt", async () => {
    const pendingImage = deferred<{
      rgba: () => Promise<Uint8Array>;
      size: () => Promise<{ width: number; height: number }>;
    }>();
    const rgba = mock(async () => new Uint8Array([255, 0, 0, 255]));
    const size = mock(async () => ({ width: 1, height: 1 }));
    mockReadImage.mockImplementation(() => pendingImage.promise);
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    screen.getByLabelText(/Environment name/i).focus();
    pendingImage.resolve({ rgba, size });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rgba).not.toHaveBeenCalled();
    expect(size).not.toHaveBeenCalled();
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("keeps a paste when switching prompt modes moves focus to the selector", async () => {
    const pendingImage = deferred<{
      rgba: () => Promise<Uint8Array>;
      size: () => Promise<{ width: number; height: number }>;
    }>();
    mockReadImage.mockImplementation(() => pendingImage.promise);
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    screen.getByLabelText(/Initial prompt/i).focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    const interactive = screen.getByRole("button", { name: /^Interactive$/ });
    interactive.focus();
    fireEvent.click(interactive);
    await act(async () =>
      pendingImage.resolve({
        rgba: async () => new Uint8Array([255, 0, 0, 255]),
        size: async () => ({ width: 1, height: 1 }),
      }),
    );

    expect(await screen.findByAltText(/initial-prompt-/)).toBeTruthy();
  });

  test("lets a second paste supersede an earlier in-flight clipboard read", async () => {
    const firstImage = deferred<{
      rgba: () => Promise<Uint8Array>;
      size: () => Promise<{ width: number; height: number }>;
    }>();
    const firstRgba = mock(async () => new Uint8Array([255, 0, 0, 255]));
    const firstSize = mock(async () => ({ width: 1, height: 1 }));
    let readCount = 0;
    mockReadImage.mockImplementation(() => {
      readCount += 1;
      if (readCount === 1) return firstImage.promise;
      return Promise.resolve({
        rgba: async () => new Uint8Array([0, 255, 0, 255]),
        size: async () => ({ width: 1, height: 1 }),
      });
    });
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const prompt = screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement;
    prompt.focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(screen.getAllByAltText(/initial-prompt-/)).toHaveLength(1));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Create environment" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    firstImage.resolve({ rgba: firstRgba, size: firstSize });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(firstRgba).not.toHaveBeenCalled();
    expect(firstSize).not.toHaveBeenCalled();
    expect(screen.getAllByAltText(/initial-prompt-/)).toHaveLength(1);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
  });

  test("suppresses image-size errors after a paste is cancelled", async () => {
    const pendingSize = deferred<{ width: number; height: number }>();
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: () => pendingSize.promise,
    }));
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={onOpenChange} onCreate={mock(async () => {})} />,
    );
    screen.getByLabelText(/Initial prompt/i).focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => pendingSize.resolve({ width: 10_000, height: 10_000 }));

    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(screen.queryByAltText(/initial-prompt-/) === null).toBe(true);
  });

  test("converts dropped images to PNG names, including extensionless and dotfiles", async () => {
    expect(pngFilenameForDroppedImage("photo.jpeg")).toBe("photo.png");
    expect(pngFilenameForDroppedImage("diagram")).toBe("diagram.png");
    expect(pngFilenameForDroppedImage(".reference")).toBe(".reference.png");
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const image = new File(["image"], "photo.jpeg", { type: "image/jpeg" });

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([image]),
    });

    await waitFor(() => expect(mockReadImage).toHaveBeenCalledWith(image));
    expect(await screen.findByAltText("photo.png")).toBeTruthy();
  });

  test("keeps the drag affordance visible until every nested drag leaves", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const dialog = screen.getByRole("dialog");
    const dataTransfer = attachmentDataTransfer([]);

    fireEvent.dragEnter(dialog, { dataTransfer });
    fireEvent.dragEnter(dialog, { dataTransfer });
    expect(screen.getByText("Drop files to attach them to the initial prompt")).toBeTruthy();
    fireEvent.dragLeave(dialog, { dataTransfer });
    expect(screen.getByText("Drop files to attach them to the initial prompt")).toBeTruthy();
    fireEvent.dragLeave(dialog, { dataTransfer });
    expect(screen.queryByText("Drop files to attach them to the initial prompt") === null).toBe(
      true,
    );

    fireEvent.dragEnter(dialog, { dataTransfer });
    fireEvent.dragLeave(dialog, { dataTransfer });
    expect(screen.queryByText("Drop files to attach them to the initial prompt") === null).toBe(
      true,
    );
  });

  test("rejects empty, oversized, and over-count drops before reading files", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const dialog = screen.getByRole("dialog");
    const empty = new File([], "empty.txt", { type: "text/plain" });
    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer([empty]) });
    expect(toastErrorMock).toHaveBeenCalledWith("File is empty", { description: "empty.txt" });

    toastErrorMock.mockClear();
    const oversized = new File(["x"], "large.bin");
    Object.defineProperty(oversized, "size", { value: 8 * 1024 * 1024 + 1 });
    const oversizedRead = mock(async () => new ArrayBuffer(1));
    Object.defineProperty(oversized, "arrayBuffer", { value: oversizedRead });
    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer([oversized]) });
    expect(toastErrorMock).toHaveBeenCalledWith(
      "File too large",
      expect.objectContaining({ description: expect.stringContaining("large.bin") }),
    );
    expect(oversizedRead).not.toHaveBeenCalled();

    toastErrorMock.mockClear();
    const tooMany = Array.from({ length: 21 }, (_, index) => new File(["x"], `file-${index}.txt`));
    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer(tooMany) });
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Too many attachments",
      expect.objectContaining({ description: expect.stringContaining("20") }),
    );
  });

  test("attaches successful siblings when one dropped file cannot be read", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const failed = new File(["bad"], "bad.txt", { type: "text/plain" });
    Object.defineProperty(failed, "arrayBuffer", {
      value: () => Promise.reject(new Error("read failed")),
    });
    const good = new File(["good"], "good.txt", { type: "text/plain" });

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([failed, good]),
    });

    expect(await screen.findByText("good.txt")).toBeTruthy();
    expect(screen.queryByText("bad.txt") === null).toBe(true);
    expect(toastErrorMock).toHaveBeenCalledWith("Could not attach file", {
      description: "bad.txt",
    });
  });

  test("rejects three 8MB files whose durable base64 JSON exceeds 32MB", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const payload = new ArrayBuffer(8 * 1024 * 1024);
    const files = Array.from({ length: 3 }, (_, index) => {
      const file = new File(["x"], `large-${index}.bin`);
      Object.defineProperty(file, "size", { value: payload.byteLength });
      Object.defineProperty(file, "arrayBuffer", { value: async () => payload });
      return file;
    });

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer(files),
    });

    await waitFor(
      () => {
        expect(toastErrorMock).toHaveBeenCalledWith(
          "Attachments too large",
          expect.objectContaining({ description: expect.stringContaining("32MB") }),
        );
      },
      { timeout: 10_000 },
    );
    for (const file of files) expect(screen.queryByText(file.name) === null).toBe(true);
  });

  test("blocks submission while a dropped file is being read", async () => {
    const pendingBuffer = deferred<ArrayBuffer>();
    const file = new File(["pending"], "pending.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: () => pendingBuffer.promise });
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([file]),
    });
    const create = screen.getByRole("button", {
      name: "Create environment",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", ctrlKey: true });
    expect(onCreate).not.toHaveBeenCalled();

    await act(async () => pendingBuffer.resolve(new TextEncoder().encode("pending").buffer));
    expect(await screen.findByText("pending.txt")).toBeTruthy();
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  });

  test("keeps a pending drop and the prompt when switching to Interactive", async () => {
    const pendingBuffer = deferred<ArrayBuffer>();
    const file = new File(["pending"], "pending.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: () => pendingBuffer.promise });
    const onCreate = mock(async (_options: unknown) => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Inspect the attachment" },
    });
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([file]),
    });
    fireEvent.click(screen.getByRole("button", { name: /^Interactive$/ }));
    const create = screen.getByRole("button", {
      name: "Create environment",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", ctrlKey: true });
    expect(onCreate).not.toHaveBeenCalled();

    await act(async () => pendingBuffer.resolve(new TextEncoder().encode("pending").buffer));
    expect(await screen.findByText("pending.txt")).toBeTruthy();
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]).toContainEqual(
      expect.objectContaining({
        initialPrompt: "Inspect the attachment",
        interactionMode: "interactive",
        initialPromptAttachments: [expect.objectContaining({ name: "pending.txt" })],
      }),
    );
  });

  test("discards a pending drop when the dialog resets", async () => {
    const pendingBuffer = deferred<ArrayBuffer>();
    const file = new File(["pending"], "cancelled.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: () => pendingBuffer.promise });
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={onOpenChange} onCreate={mock(async () => {})} />,
    );
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([file]),
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => pendingBuffer.resolve(new TextEncoder().encode("late").buffer));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByText("cancelled.txt") === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("discards a pending drop after unmount or disabling agent launch", async () => {
    const unmountedBuffer = deferred<ArrayBuffer>();
    const unmountedFile = new File(["pending"], "unmounted.txt");
    Object.defineProperty(unmountedFile, "arrayBuffer", { value: () => unmountedBuffer.promise });
    const first = renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([unmountedFile]),
    });
    first.unmount();
    await act(async () => unmountedBuffer.resolve(new TextEncoder().encode("late").buffer));
    expect(toastSuccessMock).not.toHaveBeenCalled();

    const disabledBuffer = deferred<ArrayBuffer>();
    const disabledFile = new File(["pending"], "disabled.txt");
    Object.defineProperty(disabledFile, "arrayBuffer", { value: () => disabledBuffer.promise });
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([disabledFile]),
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Launch agent" }));
    await act(async () => disabledBuffer.resolve(new TextEncoder().encode("late").buffer));
    fireEvent.click(screen.getByRole("checkbox", { name: "Launch agent" }));
    expect(screen.queryByText("disabled.txt") === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("merges concurrent drops without losing the later attachment", async () => {
    const firstBuffer = deferred<ArrayBuffer>();
    const first = new File(["first"], "first.txt");
    Object.defineProperty(first, "arrayBuffer", { value: () => firstBuffer.promise });
    const second = new File(["second"], "second.txt");
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={mock(async () => {})} />,
    );
    const dialog = screen.getByRole("dialog");

    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer([first]) });
    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer([second]) });
    expect(await screen.findByText("second.txt")).toBeTruthy();
    await act(async () => firstBuffer.resolve(new TextEncoder().encode("first").buffer));

    expect(await screen.findByText("first.txt")).toBeTruthy();
    expect(screen.getByText("second.txt")).toBeTruthy();
  });

  test("adds, validates, updates, and removes port mappings", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Port configuration/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add port mapping" }));
    const containerPort = screen.getByPlaceholderText("Container");
    const hostPort = screen.getByPlaceholderText("Host");
    fireEvent.change(containerPort, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", metaKey: true });
    expect(onCreate).not.toHaveBeenCalled();

    fireEvent.change(containerPort, { target: { value: "8080" } });
    fireEvent.change(hostPort, { target: { value: "18080" } });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          portMappings: [{ containerPort: 8080, hostPort: 18080, protocol: "tcp" }],
        }),
      );
    });

    cleanup();
    onCreate.mockClear();
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        defaultPortMappings={[{ containerPort: 3000, hostPort: 3000, protocol: "tcp" }]}
      />,
    );
    const trashButton = document.querySelector("svg.lucide-trash-2")?.closest("button");
    expect(trashButton).toBeTruthy();
    fireEvent.click(trashButton!);
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ portMappings: [] }));
    });
  });

  test("submits a UDP port mapping", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        defaultPortMappings={[{ containerPort: 5353, hostPort: 5353, protocol: "tcp" }]}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Protocol" }));
    const udpOption = await screen.findByRole("option", { name: "UDP" });
    fireEvent.click(udpOption);
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          portMappings: [{ containerPort: 5353, hostPort: 5353, protocol: "udp" }],
        }),
      );
    });
  });

  test("rejects empty and out-of-range ports and accepts both boundaries", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        defaultPortMappings={[{ containerPort: 3000, hostPort: 3000, protocol: "tcp" }]}
      />,
    );
    const containerPort = screen.getByPlaceholderText("Container");
    const hostPort = screen.getByPlaceholderText("Host");
    const createButton = screen.getByRole("button", {
      name: "Create environment",
    }) as HTMLButtonElement;

    for (const invalidHostPort of ["", "0", "-1"]) {
      fireEvent.change(hostPort, { target: { value: invalidHostPort } });
      expect(createButton.disabled).toBe(true);
    }
    fireEvent.change(hostPort, { target: { value: "1" } });
    for (const invalidContainerPort of ["", "0", "-1"]) {
      fireEvent.change(containerPort, { target: { value: invalidContainerPort } });
      expect(createButton.disabled).toBe(true);
    }
    fireEvent.change(containerPort, { target: { value: "1" } });
    expect(createButton.disabled).toBe(false);

    fireEvent.change(hostPort, { target: { value: "65536" } });
    expect(createButton.disabled).toBe(true);
    fireEvent.change(hostPort, { target: { value: "65535" } });
    fireEvent.change(containerPort, { target: { value: "65536" } });
    expect(createButton.disabled).toBe(true);
    fireEvent.change(containerPort, { target: { value: "65535" } });
    expect(createButton.disabled).toBe(false);

    fireEvent.click(createButton);
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          portMappings: [{ containerPort: 65535, hostPort: 65535, protocol: "tcp" }],
        }),
      );
    });
  });

  test("rejects invalid ports again at form submission time", () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        defaultPortMappings={[{ containerPort: 0, hostPort: 3000, protocol: "tcp" }]}
      />,
    );

    const form = screen.getByRole("dialog").querySelector("form");
    expect(form).toBeTruthy();
    fireEvent.submit(form!);

    expect(onCreate).not.toHaveBeenCalled();
  });

  test("ignores hidden invalid port mappings when creating a local environment", async () => {
    const onCreate = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={onCreate}
        defaultPortMappings={[{ containerPort: 3000, hostPort: 3000, protocol: "tcp" }]}
      />,
    );
    const createButton = screen.getByRole("button", {
      name: "Create environment",
    }) as HTMLButtonElement;

    fireEvent.change(screen.getByPlaceholderText("Host"), { target: { value: "0" } });
    expect(createButton.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Local/ }));

    expect(createButton.disabled).toBe(false);
    fireEvent.click(createButton);
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentType: "local",
          portMappings: [],
        }),
      );
    });
  });

  test("keeps the dialog open when environment creation rejects", async () => {
    const onOpenChange = mock(() => {});
    const onCreate = mock(async () => {
      throw new Error("creation failed");
    });
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={onOpenChange} onCreate={onCreate} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(toastErrorMock).toHaveBeenCalledWith("Could not create environment", {
      description: "creation failed",
    });
  });

  test("keeps the form intact when a creation preflight defers submission", async () => {
    const onOpenChange = mock(() => {});
    const onCreate = mock(async () => false);
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={onOpenChange} onCreate={onCreate} />,
    );
    const nameInput = screen.getByLabelText(/Environment name/i);
    fireEvent.change(nameInput, { target: { value: "Keep this name" } });

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect((nameInput as HTMLInputElement).value).toBe("Keep this name");
  });
});

describe("CreateEnvironmentDialog feature builds", () => {
  beforeEach(() => {
    cleanup();
    appCommandStore(configStore).setState({
      config: structuredClone(defaultConfig),
      isLoading: false,
      error: null,
    });
    appCommandStore(agentModelCatalogStore).setState({
      claudeModels: defaultClaudeModels,
      codexModels: defaultCodexModels,
      cursorModels: [],
      grokModels: [],
      piModels: [],
    });
    mockReadImage.mockReset();
    mockReadImage.mockImplementation(() => Promise.reject(new Error("no image")));
    toastSuccessMock.mockReset();
    toastErrorMock.mockReset();
    putImageData.mockReset();
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,QUJD") as typeof HTMLCanvasElement.prototype.toDataURL;
    invokeMock.mockReset();
    invokeMock.mockImplementation((command: string) => {
      if (command === "get_opencode_model_preferences") {
        return Promise.resolve({ recent: [], favorite: [], variant: {} });
      }
      if (command === "get_opencode_model_catalog_cache") {
        return Promise.resolve(null);
      }
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    cleanup();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
  });

  /** Opens the Build section's feature option and fills the ticket. */
  function chooseFeature(fields: {
    name?: string;
    description?: string;
    acceptanceCriteria?: string;
  }) {
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    if (fields.name !== undefined) {
      fireEvent.change(screen.getByLabelText(/Feature name/i), {
        target: { value: fields.name },
      });
    }
    if (fields.description !== undefined) {
      fireEvent.change(screen.getByLabelText(/^Description$/i), {
        target: { value: fields.description },
      });
    }
    if (fields.acceptanceCriteria !== undefined) {
      fireEvent.change(screen.getByLabelText(/Acceptance criteria/i), {
        target: { value: fields.acceptanceCriteria },
      });
    }
  }

  test("starts on the prompt option and swaps the fields when a feature is chosen", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );

    expect(screen.getByLabelText(/Initial prompt/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Feature name/i) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));

    expect(screen.getByLabelText(/Feature name/i)).toBeTruthy();
    expect(screen.getByLabelText(/Acceptance criteria/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Initial prompt/i) === null).toBe(true);
  });

  test("shares the initial prompt text with the feature description in both directions", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Add a dark mode toggle." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    const description = screen.getByLabelText(/^Description$/i) as HTMLTextAreaElement;
    expect(description.value).toBe("Add a dark mode toggle.");

    fireEvent.change(description, {
      target: { value: "Add a dark mode toggle to the header." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Task" }));
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
      "Add a dark mode toggle to the header.",
    );
  });

  test("saves a feature description on cancel and restores it for either intent", () => {
    const props = {
      projectId: "feature-description-draft",
      onOpenChange: mock(() => {}),
      onCreate: mock(async () => {}),
      onCreateFeatureBuild: mock(async () => true),
    };
    const { rerender } = renderInAppCommandScope(<CreateEnvironmentDialog open {...props} />);
    chooseFeature({ description: "  Keep this feature description.  " });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onOpenChange).toHaveBeenCalledWith(false);

    rerender(<CreateEnvironmentDialog open={false} {...props} />);
    rerender(<CreateEnvironmentDialog open {...props} />);
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
      "Keep this feature description.",
    );
    chooseFeature({});
    expect((screen.getByLabelText(/^Description$/i) as HTMLTextAreaElement).value).toBe(
      "Keep this feature description.",
    );
  });

  test("preserves edited feature drafts through mobile navigation and Launch agent changes", async () => {
    const props = {
      projectId: "feature-draft-navigation",
      onOpenChange: mock(() => {}),
      onCreate: mock(async () => {}),
      onCreateFeatureBuild: mock(async (_input: CreateFeatureBuildInput) => true),
    };
    const { rerender } = renderInAppCommandScope(<CreateEnvironmentDialog open {...props} />);
    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Saved draft A" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    rerender(<CreateEnvironmentDialog open={false} {...props} />);
    rerender(<CreateEnvironmentDialog open {...props} />);
    chooseFeature({});
    props.onOpenChange.mockClear();
    const description = screen.getByLabelText(/^Description$/i) as HTMLTextAreaElement;
    expect(description.value).toBe("Saved draft A");
    fireEvent.change(description, { target: { value: "Edited description B" } });

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Agent" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(screen.getByRole("tab", { name: "Agent" }).getAttribute("aria-selected")).toBe("true");
    expect(description.value).toBe("Edited description B");
    const launchAgent = screen.getByRole("checkbox", { name: "Launch agent" });
    fireEvent.click(launchAgent);
    expect(launchAgent.getAttribute("aria-checked")).toBe("false");
    expect(description.value).toBe("Edited description B");
    fireEvent.click(launchAgent);
    expect(description.value).toBe("Edited description B");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Prompt" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(description.value).toBe("Edited description B");

    submitFeature();
    await waitFor(() => expect(props.onOpenChange).toHaveBeenLastCalledWith(false));
    expect(props.onCreateFeatureBuild).toHaveBeenCalledWith(
      expect.objectContaining({ description: "Edited description B" }),
    );
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  for (const outcome of ["successful", "deferred", "rejected"] as const) {
    test(`${outcome} feature creation ${outcome === "successful" ? "clears" : "preserves"} the saved draft`, async () => {
      const props = {
        projectId: `feature-draft-${outcome}`,
        onOpenChange: mock(() => {}),
        onCreate: mock(async () => {}),
        onCreateFeatureBuild: mock(async (_input: CreateFeatureBuildInput) => {
          if (outcome === "rejected") throw new Error("Feature creation failed");
          return outcome === "successful";
        }),
      };
      const view = renderInAppCommandScope(<CreateEnvironmentDialog open {...props} />);
      chooseFeature({ description: "Saved feature draft" });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      view.rerender(<CreateEnvironmentDialog open={false} {...props} />);
      view.rerender(<CreateEnvironmentDialog open {...props} />);
      expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
        "Saved feature draft",
      );
      props.onOpenChange.mockClear();
      chooseFeature({ description: "Edited feature submission" });

      await act(async () => {
        submitFeature();
      });
      expect(props.onCreateFeatureBuild).toHaveBeenCalledWith(
        expect.objectContaining({ description: "Edited feature submission" }),
      );
      if (outcome === "successful") {
        expect(props.onOpenChange).toHaveBeenCalledWith(false);
      } else {
        expect(props.onOpenChange).not.toHaveBeenCalled();
        expect((screen.getByLabelText(/^Description$/i) as HTMLTextAreaElement).value).toBe(
          "Edited feature submission",
        );
        if (outcome === "rejected") {
          expect(toastErrorMock).toHaveBeenCalledWith("Could not create environment", {
            description: "Feature creation failed",
          });
        }
      }

      // Remount without cancelling: cancellation would write a new draft and
      // hide whether submission preserved or deleted the previously saved one.
      view.unmount();
      renderInAppCommandScope(<CreateEnvironmentDialog open {...props} />);
      expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
        outcome === "successful" ? "" : "Saved feature draft",
      );
    });
  }

  test("submits the prompt text as the feature description", async () => {
    const onCreate = mock(async () => {});
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={onCreate}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Initial prompt/i), {
      target: { value: "Add sign in with passkeys." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    const createButton = screen.getByRole("button", { name: "Create environment" });
    expect((createButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(createButton);

    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    expect(onCreate).not.toHaveBeenCalled();
    expect(onCreateFeatureBuild.mock.calls[0]![0].description).toBe("Add sign in with passkeys.");
  });

  test("submits the ticket to the feature build handler instead of creating an environment", async () => {
    const onCreate = mock(async () => {});
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => {});
    const onOpenChange = mock(() => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={onOpenChange}
        onCreate={onCreate}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({
      name: "  Dark mode toggle  ",
      description: "Adds a toggle to the header.",
      acceptanceCriteria: "The preference survives a reload.",
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalled());
    expect(onCreate).not.toHaveBeenCalled();
    const request = onCreateFeatureBuild.mock.calls[0]![0];
    expect(request.projectId).toBe("project-1");
    expect(request.title).toBe("Dark mode toggle");
    expect(request.acceptanceCriteria).toBe("The preference survives a reload.");
    expect(request.environmentType).toBe("containerized");
    // The panel is closed, but the defaults it would display still define the
    // pipeline. Opening an editor must not make its values effective.
    expect(request.steps).toBeDefined();
    expect(request.reviewers).toHaveLength(2);
    expect(typeof request.requestId).toBe("string");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test("allows a description-only feature so the backend can generate its name", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ description: "Add sign in with passkeys." });
    const createButton = screen.getByRole("button", { name: "Create environment" });
    expect((createButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(createButton);

    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    expect(onCreateFeatureBuild.mock.calls[0]![0].title).toBe("");
    expect(onCreateFeatureBuild.mock.calls[0]![0].description).toBe("Add sign in with passkeys.");
  });

  test("keeps Create disabled when the feature has neither a name nor a description", () => {
    const onCreateFeatureBuild = mock(async () => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({});
    const createButton = screen.getByRole("button", { name: "Create environment" });
    expect((createButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(createButton);
    expect(onCreateFeatureBuild).not.toHaveBeenCalled();
  });

  test("labels the feature name as optional and explains a blank name is generated", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => true)}
      />,
    );

    chooseFeature({});
    expect(screen.getByLabelText(/Feature name \(optional\)/i)).toBeTruthy();
    expect(
      screen.getByPlaceholderText("Generated from the description if left blank"),
    ).toBeTruthy();
  });

  test("shows a pasted feature image and includes it in the build request", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Match the reference" });
    const description = screen.getByLabelText(/^Description$/i) as HTMLTextAreaElement;
    description.focus();
    expect(document.activeElement).toBe(description);
    expect(description.closest("form")).toBeTruthy();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    document.dispatchEvent(pasteEvent);

    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));
    const thumbnail = await screen.findByAltText(/initial-prompt-/);
    expect(thumbnail.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(pasteEvent.defaultPrevented).toBe(true);

    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    expect(onCreateFeatureBuild.mock.calls[0]![0].images).toEqual([
      {
        filename: expect.stringMatching(/^initial-prompt-.*\.png$/),
        data: "QUJD",
      },
    ]);
  });

  test("includes an image attached before switching from prompt to feature", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    screen.getByLabelText(/Initial prompt/i).focus();
    await act(async () => {
      document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    const thumbnail = await screen.findByAltText(/initial-prompt-/);

    chooseFeature({ name: "Use the prompt reference" });
    expect(screen.getByAltText(thumbnail.getAttribute("alt")!)).toBeTruthy();
    submitFeature();

    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    expect(onCreateFeatureBuild.mock.calls[0]![0].images).toEqual([
      {
        filename: thumbnail.getAttribute("alt")!,
        data: "QUJD",
      },
    ]);
  });

  test("leaves a text-only feature paste untouched without reading the clipboard", async () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );

    chooseFeature({ name: "Paste text normally" });
    const description = screen.getByLabelText(/^Description$/i) as HTMLTextAreaElement;
    description.focus();
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
      },
    });

    await act(async () => {
      document.dispatchEvent(pasteEvent);
      await Promise.resolve();
    });

    expect(mockReadImage).not.toHaveBeenCalled();
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(
      (screen.getByRole("button", { name: "Create environment" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("preserves prompt files while feature intent shows only reference images", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    const onCreate = mock(async (_options: ClaudeOptions) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );
    const image = new File(["image"], "reference.png", { type: "image/png" });
    const documentFile = new File(["notes"], "notes.txt", { type: "text/plain" });

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([image, documentFile]),
    });
    expect(await screen.findByAltText("reference.png")).toBeTruthy();
    expect(await screen.findByText("notes.txt")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    expect(screen.getByAltText("reference.png")).toBeTruthy();
    expect(screen.queryByText("notes.txt") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Task" }));
    expect(screen.getByAltText("reference.png")).toBeTruthy();
    expect(screen.getByText("notes.txt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0].initialPromptAttachments.map(({ name }) => name)).toEqual([
      "reference.png",
      "notes.txt",
    ]);
  });

  test("counts retained prompt files when feature mode adds an image", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    const onCreate = mock(async (_options: ClaudeOptions) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog open onOpenChange={() => {}} onCreate={onCreate} />,
    );
    const promptFiles = Array.from(
      { length: 20 },
      (_, index) => new File(["notes"], `prompt-${index}.txt`, { type: "text/plain" }),
    );

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer(promptFiles),
    });
    expect(await screen.findByText("prompt-19.txt")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([
        new File(["image"], "feature.png", { type: "image/png" }),
      ]),
    });
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Too many attachments",
      expect.objectContaining({ description: expect.stringContaining("20") }),
    );
    expect(mockReadImage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Task" }));
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]![0].initialPromptAttachments).toHaveLength(20);
  });

  test("counts retained prompt-file bytes when feature mode adds an image", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );
    const sevenMegabytes = new Uint8Array(7 * 1024 * 1024);
    const promptFiles = Array.from(
      { length: 3 },
      (_, index) => new File([sevenMegabytes], `prompt-${index}.bin`),
    );

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer(promptFiles),
    });
    // Reading 21 MiB of attachments took 1.8 s alone at a load average of 20,
    // past Testing Library's one-second default (case 2396); bound it like the
    // size check below.
    expect(await screen.findByText("prompt-2.bin", undefined, { timeout: 10_000 })).toBeTruthy();

    chooseFeature({ name: "Bound shared bytes" });
    HTMLCanvasElement.prototype.toDataURL = (() =>
      `data:image/png;base64,${"A".repeat(4_500_000)}`) as typeof HTMLCanvasElement.prototype.toDataURL;
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([
        new File(["image"], "feature.png", { type: "image/png" }),
      ]),
    });

    await waitFor(
      () =>
        expect(toastErrorMock).toHaveBeenCalledWith(
          "Attachments too large",
          expect.objectContaining({ description: expect.stringContaining("32MB") }),
        ),
      { timeout: 10_000 },
    );
    expect(screen.queryByAltText("feature.png") === null).toBe(true);
  });

  test("omits retained prompt-only files when submitting a feature build", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([
        new File(["notes"], "prompt-only.txt", { type: "text/plain" }),
      ]),
    });
    expect(await screen.findByText("prompt-only.txt")).toBeTruthy();

    chooseFeature({ name: "Ignore prompt files" });
    expect(screen.queryByText("prompt-only.txt") === null).toBe(true);
    submitFeature();

    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    expect(onCreateFeatureBuild.mock.calls[0]![0].images).toBeUndefined();
  });

  test("accepts valid feature images from mixed and extensionless drops", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );
    chooseFeature({ name: "Use dropped images" });
    const image = new File(["image"], "reference.jpg", { type: "image/jpeg" });
    const unsupported = new File(["notes"], "notes.txt", { type: "text/plain" });

    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([image, unsupported]),
    });
    expect(await screen.findByAltText("reference.png")).toBeTruthy();
    expect(screen.queryByText("notes.txt") === null).toBe(true);
    expect(toastErrorMock).toHaveBeenCalledWith("Some files were skipped", {
      description: "1 unsupported file was not attached.",
    });

    toastErrorMock.mockClear();
    const extensionless = new File(["image"], "wireframe", { type: "" });
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([extensionless]),
    });
    expect(await screen.findByAltText("wireframe.png")).toBeTruthy();
    expect(mockReadImage).toHaveBeenCalledWith(extensionless);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("rejects wholly unsupported feature drops and advertises copy dropEffect", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );
    chooseFeature({ name: "Only references" });
    const dialog = screen.getByRole("dialog");
    const dragData = attachmentDataTransfer([]);
    dragData.dropEffect = "none";
    const dragEvent = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(dragEvent, "dataTransfer", { value: dragData });
    fireEvent(dialog, dragEvent);
    expect(dragData.dropEffect).toBe("copy");

    fireEvent.drop(dialog, {
      dataTransfer: attachmentDataTransfer([
        new File(["notes"], "notes.txt", { type: "text/plain" }),
      ]),
    });
    expect(toastErrorMock).toHaveBeenCalledWith("Only images can be attached to a feature");
    expect(mockReadImage).not.toHaveBeenCalled();
  });

  test("cancels an in-flight feature drop when the intent changes", async () => {
    const pendingImage = deferred<{
      rgba: () => Promise<Uint8Array>;
      size: () => Promise<{ width: number; height: number }>;
    }>();
    const rgba = mock(async () => new Uint8Array([255, 0, 0, 255]));
    const size = mock(async () => ({ width: 1, height: 1 }));
    mockReadImage.mockImplementation(() => pendingImage.promise);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );
    chooseFeature({ name: "Cancel stale drop" });
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([
        new File(["image"], "late.png", { type: "image/png" }),
      ]),
    });
    await waitFor(() => expect(mockReadImage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Task" }));
    await act(async () => pendingImage.resolve({ rgba, size }));

    expect(rgba).not.toHaveBeenCalled();
    expect(screen.queryByAltText("late.png") === null).toBe(true);
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Create environment" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("removes a feature reference before submitting", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );
    chooseFeature({ name: "Remove the old reference" });
    const image = new File(["image"], "obsolete.png", { type: "image/png" });
    fireEvent.drop(screen.getByRole("dialog"), {
      dataTransfer: attachmentDataTransfer([image]),
    });
    expect(await screen.findByAltText("obsolete.png")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove obsolete.png" }));
    expect(screen.queryByAltText("obsolete.png") === null).toBe(true);

    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    expect(onCreateFeatureBuild.mock.calls[0]![0].images).toBeUndefined();
  });

  test("enforces feature attachment count and total stored-size limits", async () => {
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );
    chooseFeature({ name: "Bound references" });
    const dialog = screen.getByRole("dialog");
    const tooMany = Array.from(
      { length: 21 },
      (_, index) => new File(["image"], `reference-${index}.png`, { type: "image/png" }),
    );
    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer(tooMany) });
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Too many attachments",
      expect.objectContaining({ description: expect.stringContaining("20") }),
    );
    expect(mockReadImage).not.toHaveBeenCalled();

    toastErrorMock.mockClear();
    const nearLimitBase64 = "A".repeat(11_184_808);
    HTMLCanvasElement.prototype.toDataURL = (() =>
      `data:image/png;base64,${nearLimitBase64}`) as typeof HTMLCanvasElement.prototype.toDataURL;
    const largeImages = Array.from(
      { length: 3 },
      (_, index) => new File(["image"], `large-${index}.png`, { type: "image/png" }),
    );
    fireEvent.drop(dialog, { dataTransfer: attachmentDataTransfer(largeImages) });
    await waitFor(
      () =>
        expect(toastErrorMock).toHaveBeenCalledWith(
          "Attachments too large",
          expect.objectContaining({ description: expect.stringContaining("32MB") }),
        ),
      { timeout: 10_000 },
    );
    for (const image of largeImages) {
      expect(screen.queryByAltText(image.name) === null).toBe(true);
    }
  });

  test("surfaces backend feature-image validation errors without closing the dialog", async () => {
    const onOpenChange = mock(() => {});
    const onCreateFeatureBuild = mock(async () => {
      throw new Error("Feature images exceed the 32MB total limit");
    });
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={onOpenChange}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );
    chooseFeature({ name: "Reject oversized payload" });
    submitFeature();

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Could not create environment", {
        description: "Feature images exceed the 32MB total limit",
      }),
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect((screen.getByLabelText(/Feature name/i) as HTMLInputElement).value).toBe(
      "Reject oversized payload",
    );
  });

  test("submits the configured panel defaults without opening customization", async () => {
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    config.global.agentSettings = {
      ...config.global.agentSettings,
      actionDefaults: {
        newProject: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" },
        review: { platform: "claude", model: "opus[1m]", reasoningEffort: "high" },
        review2: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "xhigh" },
        addressFindings: { platform: "claude", model: "sonnet", reasoningEffort: "medium" },
        pr: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "low" },
        resolve: { platform: "claude", model: "haiku" },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Default model parity" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));

    const request = onCreateFeatureBuild.mock.calls[0]![0];
    expect(request.reviewers).toEqual([
      { agent: "claude", model: "opus[1m]", reasoningEffort: "high" },
      { agent: "codex", model: "gpt-6.1-sol", reasoningEffort: "xhigh" },
    ]);
    expect(request.steps).toEqual({
      build: { agent: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" },
      review: { agent: "claude", model: "opus[1m]", reasoningEffort: "high" },
      "address-findings": { agent: "claude", model: "sonnet", reasoningEffort: "medium" },
      verify: { agent: "claude", model: "sonnet", reasoningEffort: "medium" },
      pr: { agent: "codex", model: "gpt-6.1-sol", reasoningEffort: "low" },
      "resolve-conflicts": { agent: "claude", model: "haiku" },
    });
  });

  test("uses the visible Default Agent, model and reasoning for a closed feature build", async () => {
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    appCommandStore(configStore).setState({ config });
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Use the visible model" });
    await selectAgentPlatform("Codex");
    await selectAgentModel(/GPT-6-Luna/);
    await selectReasoning("High");
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));

    const request = onCreateFeatureBuild.mock.calls[0]![0];
    expect(request.agentType).toBe("codex");
    expect(request.steps?.build).toEqual({
      agent: "codex",
      model: "gpt-6-luna",
      reasoningEffort: "high",
    });
  });

  test("will not submit a feature with no name", () => {
    const onCreateFeatureBuild = mock(async () => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "   " });
    expect(
      (screen.getByRole("button", { name: "Create environment" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  /**
   * The idempotency key's whole job is to tell "the same request again" from
   * "a different request". The backend binds a key to the arguments it first
   * saw and refuses to reuse it for anything else — and a create can fail
   * *after* it wrote the ticket — so getting this wrong locks the user out of
   * their own dialog rather than costing them a duplicate.
   */
  function submitFeature() {
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
  }

  test("reuses the request id when an unchanged create is retried", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => false);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(2));

    const first = onCreateFeatureBuild.mock.calls[0]![0];
    const second = onCreateFeatureBuild.mock.calls[1]![0];
    // A response that never arrived is indistinguishable from one that was
    // lost, so the identical retry has to land on the same ticket.
    expect(second.requestId).toBe(first.requestId);
  });

  test("pins implicit reviewers and the request id across a late catalog refresh", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => false);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));

    act(() => {
      appCommandStore(agentModelCatalogStore).setState({
        claudeModels: [
          {
            id: "late-catalog-model",
            name: "Late catalog model",
            supportedEffortLevels: ["high"],
          },
        ],
      });
    });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(2));

    const first = onCreateFeatureBuild.mock.calls[0]![0];
    const second = onCreateFeatureBuild.mock.calls[1]![0];
    expect(second.reviewers).toEqual(first.reviewers);
    expect(second.steps).toEqual(first.steps);
    expect(second.requestId).toBe(first.requestId);
  });

  test("mints a new request id when the ticket is edited after a failed create", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => false);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));

    // The create failed after writing its ticket; the user changes something
    // and tries again, which is the only way out of a provisioning failure.
    chooseFeature({ name: "Dark mode toggle v2" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(2));

    const first = onCreateFeatureBuild.mock.calls[0]![0];
    const second = onCreateFeatureBuild.mock.calls[1]![0];
    expect(second.title).toBe("Dark mode toggle v2");
    expect(second.requestId).not.toBe(first.requestId);
  });

  test("mints a new request id for the next feature after one succeeds", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => true);
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));

    // A success resets the form, so this is a second feature rather than a
    // retry of the first one.
    chooseFeature({ name: "Dark mode toggle" });
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(2));

    const first = onCreateFeatureBuild.mock.calls[0]![0];
    const second = onCreateFeatureBuild.mock.calls[1]![0];
    expect(second.title).toBe(first.title);
    expect(second.requestId).not.toBe(first.requestId);
  });

  test("cannot start a feature build when the caller offers no handler", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    expect(
      (screen.getByRole("button", { name: "Create environment" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("offers a model per step behind Advanced, with two reviewers by default", async () => {
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    // The panel is folded away until it is asked for.
    expect(screen.queryByRole("switch", { name: "Customize models" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Advanced 2 reviewers" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Advanced/ }));
    fireEvent.click(screen.getByRole("switch", { name: "Customize models" }));

    expect(screen.getByLabelText("Build agent, model and reasoning")).toBeTruthy();
    expect(
      screen.getByLabelText("Review preparation & consolidation agent, model and reasoning"),
    ).toBeTruthy();
    expect(screen.getByLabelText("Address Findings agent, model and reasoning")).toBeTruthy();
    expect(screen.getByLabelText("Verify agent, model and reasoning")).toBeTruthy();
    expect(screen.getByLabelText("Pull request agent, model and reasoning")).toBeTruthy();
    expect(screen.getByLabelText("Resolve conflicts agent, model and reasoning")).toBeTruthy();
    expect(screen.getByLabelText("Review 1 agent, model and reasoning")).toBeTruthy();
    expect(screen.getByLabelText("Review 2 agent, model and reasoning")).toBeTruthy();
    const modelCustomization = screen.getByRole("group", {
      name: "Pipeline model customization",
    });
    expect(
      within(modelCustomization)
        .getAllByRole("combobox")
        .map((picker) => picker.getAttribute("aria-label")),
    ).toEqual([
      "Build agent, model and reasoning",
      "Review preparation & consolidation agent, model and reasoning",
      "Review 1 agent, model and reasoning",
      "Review 2 agent, model and reasoning",
      "Address Findings agent, model and reasoning",
      "Verify agent, model and reasoning",
      "Pull request agent, model and reasoning",
      "Resolve conflicts agent, model and reasoning",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalled());
    const request = onCreateFeatureBuild.mock.calls[0]![0];
    expect((request.reviewers as unknown[]).length).toBe(2);
    expect((request.steps as Record<string, unknown>).verify).toEqual({
      agent: "claude",
      model: "sonnet",
    });
  });

  test("turning customization off discards reviewer edits and uses configured defaults", async () => {
    const config = structuredClone(defaultConfig);
    config.global.enabledAgentPlatforms = ["claude", "codex"];
    config.global.agentSettings = {
      ...config.global.agentSettings,
      actionDefaults: {
        newProject: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" },
        review: { platform: "claude", model: "opus[1m]", reasoningEffort: "high" },
        review2: { platform: "claude", model: "sonnet", reasoningEffort: "medium" },
        addressFindings: { platform: "claude", model: "sonnet", reasoningEffort: "medium" },
        pr: { platform: "codex", model: "gpt-6.1-sol", reasoningEffort: "low" },
        resolve: { platform: "claude", model: "haiku" },
      },
    };
    appCommandStore(configStore).setState({ config });
    const onCreateFeatureBuild = mock(async (_input: CreateFeatureBuildInput) => {});
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={onCreateFeatureBuild}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    fireEvent.click(screen.getByRole("button", { name: /Advanced/ }));
    const customize = screen.getByRole("switch", { name: "Customize models" });
    fireEvent.click(customize);

    const review2 = screen.getByLabelText("Review 2 agent, model and reasoning");
    fireEvent.pointerDown(review2, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("button", { name: "codex models" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() =>
      expect(
        review2
          .querySelector("[data-native-model-platform]")
          ?.getAttribute("data-native-model-platform"),
      ).toBe("codex"),
    );

    fireEvent.click(customize);
    submitFeature();
    await waitFor(() => expect(onCreateFeatureBuild).toHaveBeenCalledTimes(1));

    const request = onCreateFeatureBuild.mock.calls[0]![0];
    expect(request.reviewers).toEqual([
      { agent: "claude", model: "opus[1m]", reasoningEffort: "high" },
      { agent: "claude", model: "sonnet", reasoningEffort: "medium" },
    ]);
    expect(request.steps).toEqual({
      build: { agent: "codex", model: "gpt-6.1-sol", reasoningEffort: "high" },
      review: { agent: "claude", model: "opus[1m]", reasoningEffort: "high" },
      "address-findings": { agent: "claude", model: "sonnet", reasoningEffort: "medium" },
      verify: { agent: "claude", model: "sonnet", reasoningEffort: "medium" },
      pr: { agent: "codex", model: "gpt-6.1-sol", reasoningEffort: "low" },
      "resolve-conflicts": { agent: "claude", model: "haiku" },
    });
  });

  test("adds and removes reviewers, and never removes the last one", () => {
    renderInAppCommandScope(
      <CreateEnvironmentDialog
        open
        projectId="project-1"
        onOpenChange={() => {}}
        onCreate={mock(async () => {})}
        onCreateFeatureBuild={mock(async () => {})}
      />,
    );

    chooseFeature({ name: "Dark mode toggle" });
    fireEvent.click(screen.getByRole("button", { name: /Advanced/ }));
    fireEvent.click(screen.getByRole("switch", { name: "Customize models" }));

    fireEvent.click(screen.getByRole("button", { name: "Add review" }));
    expect(screen.getByLabelText("Review 3 agent, model and reasoning")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove review 3" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove review 2" }));
    expect(screen.queryByLabelText("Review 2 agent, model and reasoning") === null).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Remove review 1" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
