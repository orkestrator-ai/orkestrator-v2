import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realDialog from "@/components/ui/dialog";

const realDialogSnapshot = { ...realDialog };

// The picker lives inside a portalled Radix dialog, which hides everything
// outside it from the accessibility tree — including the dropdown's own portal.
// Rendering the dialog as plain markup keeps both queryable.
mock.module("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <div role="dialog">{children}</div>
  ),
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

import { AgentLaunchDialog, type AgentLaunchSelection } from "./AgentLaunchDialog";
import type { AgentModelCatalog } from "@/lib/agent-launch";
import { configStore } from "@/stores/configStore";
import { appCommandStore } from "@/test/app-command-store";

afterEach(cleanup);
afterAll(() => {
  mock.module("@/components/ui/dialog", () => realDialogSnapshot);
});
beforeEach(() => {
  const config = appCommandStore(configStore).getState().config;
  appCommandStore(configStore).setState({
    config: {
      ...config,
      global: {
        ...config.global,
        enabledAgentPlatforms: ["claude", "codex", "opencode"],
        favoriteModels: [],
      },
    },
  });
});

const catalog: AgentModelCatalog = {
  claude: [
    { id: "claude-a", name: "Claude A", reasoningEfforts: ["low", "high"], supportsSpeed: true },
    { id: "claude-fixed", name: "Claude Fixed", reasoningEfforts: [] },
  ],
  codex: [{ id: "codex-a", name: "Codex A", reasoningEfforts: ["medium", "high"] }],
  opencode: [
    {
      id: "provider/model-a",
      name: "OpenCode A",
      providerLabel: "Provider Cloud",
      reasoningEfforts: ["fast"],
    },
  ],
};

function renderDialog(overrides: Partial<Parameters<typeof AgentLaunchDialog>[0]> = {}) {
  const onConfirm = mock((_selection: AgentLaunchSelection) => undefined);
  const props = {
    open: true,
    onOpenChange: () => undefined,
    defaultAgent: "claude" as const,
    catalog,
    enabledAgents: ["claude", "codex", "opencode"] as const satisfies readonly string[],
    targetBranch: "main",
    onConfirm,
    ...overrides,
  } as Parameters<typeof AgentLaunchDialog>[0] & { onConfirm: typeof onConfirm };
  return { onConfirm, props, ...renderInAppCommandScope(<AgentLaunchDialog {...props} />) };
}

function picker() {
  return screen.getByRole("combobox", { name: "Agent, model and reasoning" });
}

function openPicker() {
  const trigger = picker();
  act(() => {
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
  });
  return trigger;
}

/**
 * Choosing a platform, model or effort leaves the menu open, and an open Radix
 * menu hides the rest of the dialog from the accessibility tree, so the
 * dialog's own controls are unreachable until it is dismissed.
 */
function closePicker() {
  act(() => {
    fireEvent.keyDown(document.body, { key: "Escape" });
  });
}

function submit() {
  fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
}

describe("AgentLaunchDialog", () => {
  test("adapts the shared model picker for run-script creation", () => {
    const { onConfirm } = renderDialog({
      kind: "create-script",
      targetBranch: undefined,
      preferredModels: { claude: "claude-a" },
      preferredReasoningEfforts: { claude: "high" },
    });

    expect(screen.getByRole("heading", { name: "Configure run script" })).toBeTruthy();
    expect(screen.getByText(/orkestrator-ai.json/)).toBeTruthy();
    expect(screen.getByText(/Claude · Claude A · high effort/)).toBeTruthy();
    expect(screen.queryByText(/into main/) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "claude",
      model: "claude-a",
      reasoningEffort: "high",
    });
  });

  test("adapts the shared model picker for conflict resolution", () => {
    const { onConfirm } = renderDialog({
      kind: "resolve-conflicts",
      targetBranch: "release",
    });

    expect(screen.getByRole("heading", { name: "Configure conflict resolution" })).toBeTruthy();
    expect(screen.getByText(/merge conflicts against/).textContent).toContain("release");
    expect(screen.getByText(/against release/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "claude",
        model: "claude-a",
      }),
    );
  });

  test("launches the preferred model and effort of the default agent", () => {
    const { onConfirm } = renderDialog({
      preferredModels: { claude: "claude-a" },
      preferredReasoningEfforts: { claude: "high" },
    });

    expect(screen.getByRole("heading", { name: "Configure pull request" })).toBeTruthy();
    expect(picker().textContent).toContain("Claude A");
    expect(picker().textContent).toContain("High");
    expect(screen.getByText(/Claude · Claude A · high effort · into main/)).toBeTruthy();

    submit();
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "claude",
      model: "claude-a",
      reasoningEffort: "high",
    });
  });

  /**
   * Configuration persists a Claude model in its resolved space
   * (`claude-sonnet-5`) while the catalogue is keyed by alias (`sonnet`), so the
   * preference has to be matched through `resolvedModel`. A miss here is silent:
   * the dialog would simply open on the catalogue's first entry.
   */
  test("matches a preferred model stored in the agent's resolved id space", () => {
    const { onConfirm } = renderDialog({
      catalog: {
        ...catalog,
        claude: [
          {
            id: "opus",
            name: "Claude Opus",
            reasoningEfforts: ["low", "high"],
            resolvedModel: "claude-opus-5",
          },
          {
            id: "sonnet",
            name: "Claude Sonnet",
            reasoningEfforts: ["low", "high"],
            resolvedModel: "claude-sonnet-5",
          },
        ],
      },
      preferredModels: { claude: "claude-sonnet-5" },
      preferredReasoningEfforts: { claude: "high" },
    });

    expect(picker().textContent).toContain("Claude Sonnet");

    // The catalogue id, not the resolved one, is what the launch must carry.
    submit();
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "claude",
      model: "sonnet",
      reasoningEffort: "high",
    });
  });

  test.each([false, true])(
    "follows late defaults while preserving edits (picker edited: %s)",
    (edited) => {
      const hydratedCatalog: AgentModelCatalog = {
        ...catalog,
        claude: [
          ...catalog.claude,
          {
            id: "claude-live",
            name: "Claude Live",
            reasoningEfforts: ["high"],
            supportsSpeed: true,
          },
        ],
      };
      const { onConfirm, props, rerender } = renderDialog({
        editableTargetBranch: true,
        preferredModels: { claude: "claude-live" },
        preferredFastModes: { claude: true },
      });
      expect(picker().textContent).toContain("Claude A");
      fireEvent.change(screen.getByLabelText("Target branch"), { target: { value: "release" } });
      if (edited) {
        openPicker();
        fireEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
        closePicker();
      }

      rerender(<AgentLaunchDialog {...props} catalog={hydratedCatalog} />);
      expect(picker().textContent).toContain(edited ? "Claude A" : "Claude Live");
      submit();
      expect(onConfirm).toHaveBeenCalledWith({
        agent: "claude",
        model: edited ? "claude-a" : "claude-live",
        reasoningEffort: edited ? "low" : undefined,
        fastMode: true,
        targetBranch: "release",
      });
    },
  );

  test("names the base branch the pull request will target", () => {
    renderDialog({ targetBranch: "release/2.10" });

    expect(screen.getByText(/against/).textContent).toContain("release/2.10");
    expect(screen.getByText(/into release\/2\.10/)).toBeTruthy();
  });

  test("launches into a target branch chosen in the dialog", () => {
    const { onConfirm } = renderDialog({
      editableTargetBranch: true,
      targetBranchSuggestions: ["main", "develop"],
    });

    const field = screen.getByLabelText("Target branch") as HTMLInputElement;
    expect(field.value).toBe("main");
    fireEvent.change(field, { target: { value: " develop " } });

    expect(screen.getByText(/into develop/)).toBeTruthy();
    submit();
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ targetBranch: "develop" }));
  });

  test("refuses a target branch that is not a safe branch name", () => {
    const { onConfirm } = renderDialog({ editableTargetBranch: true });

    fireEvent.change(screen.getByLabelText("Target branch"), { target: { value: "main; rm" } });

    const confirm = screen.getByRole("button", { name: "Create pull request" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Enter a valid branch name.")).toBeTruthy();
    fireEvent.submit(confirm.closest("form")!);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test("blocks an unsafe configured default until it is edited", () => {
    const { onConfirm } = renderDialog({
      editableTargetBranch: true,
      targetBranch: "main; unsafe",
    });
    const field = screen.getByLabelText("Target branch") as HTMLInputElement;
    const confirm = screen.getByRole("button", {
      name: "Create pull request",
    }) as HTMLButtonElement;
    expect(field.value).toBe("main; unsafe");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(confirm.disabled).toBe(true);
    fireEvent.submit(confirm.closest("form")!);
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "release/2.0" } });
    expect(field.getAttribute("aria-invalid")).toBe("false");
    expect(confirm.disabled).toBe(false);
    submit();
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ targetBranch: "release/2.0" }),
    );
  });

  test("resets an edited target branch on reopen", () => {
    const { props, rerender } = renderDialog({ editableTargetBranch: true });

    fireEvent.change(screen.getByLabelText("Target branch"), { target: { value: "develop" } });
    rerender(<AgentLaunchDialog {...props} open={false} />);
    rerender(<AgentLaunchDialog {...props} open />);

    expect((screen.getByLabelText("Target branch") as HTMLInputElement).value).toBe("main");
  });

  test("switches provider, model and effort together from the picker", () => {
    const { onConfirm } = renderDialog({
      preferredModels: { codex: "codex-a" },
      preferredReasoningEfforts: { codex: "medium" },
    });

    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    closePicker();

    expect(picker().textContent).toContain("Codex A");
    expect(picker().textContent).toContain("Medium");

    submit();
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "codex",
      model: "codex-a",
      reasoningEffort: "medium",
    });
  });

  test("adopts the provider of a model chosen from another catalogue", () => {
    const { onConfirm } = renderDialog();

    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "opencode models" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /OpenCode A/ }));
    closePicker();

    submit();
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "opencode",
      model: "provider/model-a",
      reasoningEffort: undefined,
    });
  });

  test("renders provider captions passed through by the launch dialog", () => {
    renderDialog({ defaultAgent: "opencode" });

    openPicker();
    const row = screen.getByRole("menuitemradio", { name: /OpenCode A/ });
    expect(row.textContent).toContain("Provider Cloud");
    closePicker();
  });

  test("selects a reasoning effort offered by the chosen model", () => {
    const { onConfirm } = renderDialog({ preferredModels: { claude: "claude-a" } });

    openPicker();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    closePicker();

    expect(picker().textContent).toContain("High");
    submit();
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "claude",
      model: "claude-a",
      reasoningEffort: "high",
    });
  });

  test("drops an effort the newly chosen model does not offer", () => {
    const { onConfirm } = renderDialog({
      preferredModels: { claude: "claude-a" },
      preferredReasoningEfforts: { claude: "high" },
    });

    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "claude models" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Claude Fixed/ }));
    closePicker();

    expect(screen.getByText("This model uses its default reasoning setting.")).toBeTruthy();
    submit();
    expect(onConfirm).toHaveBeenCalledWith({
      agent: "claude",
      model: "claude-fixed",
      reasoningEffort: undefined,
    });
  });

  test("offers only the providers the user has enabled", () => {
    renderDialog({ enabledAgents: ["claude", "codex"] });

    openPicker();
    expect(screen.getByRole("button", { name: "claude models" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "opencode models" }) === null).toBe(true);
  });

  test("closes without launching when cancelled", () => {
    const onOpenChange = mock((_open: boolean) => undefined);
    const { onConfirm } = renderDialog({ onOpenChange });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test("shows a launch error and disables confirmation while the target is invalid", () => {
    const { onConfirm } = renderDialog({
      confirmDisabled: true,
      error: "The environment is no longer running.",
    });

    expect(screen.getByRole("alert").textContent).toContain("no longer running");
    const confirm = screen.getByRole("button", { name: "Create pull request" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.submit(confirm.closest("form")!);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test("presents a launch in flight as progress rather than a fault", () => {
    const onOpenChange = mock((_open: boolean) => undefined);
    const { onConfirm } = renderDialog({
      kind: "resolve-conflicts",
      busy: true,
      onOpenChange,
    });

    // The user submitted successfully a moment ago. A destructive alert here
    // would tell them their own launch had failed for as long as it took.
    expect(screen.getByRole("status").textContent).toContain("Launching");
    expect(screen.queryByRole("alert") === null).toBe(true);

    const confirm = screen.getByRole("button", { name: "Resolve conflicts" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect((cancel as HTMLButtonElement).disabled).toBe(true);
    expect(picker().closest("fieldset")?.disabled).toBe(true);
    expect(confirm.closest("form")?.getAttribute("aria-busy")).toBe("true");

    fireEvent.click(confirm);
    fireEvent.submit(confirm.closest("form")!);
    fireEvent.click(cancel);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  test("lets a retry in flight supersede the error it is retrying", () => {
    renderDialog({
      kind: "resolve-conflicts",
      busy: true,
      error: "The environment may no longer be ready or the maximum tab count was reached.",
    });

    expect(screen.getByRole("status").textContent).toContain("Launching");
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("reconfigures itself on every open, including the first", () => {
    const { props, rerender } = renderDialog({
      open: false,
      preferredModels: { claude: "claude-fixed" },
    });
    expect(screen.queryByRole("dialog") === null).toBe(true);

    rerender(<AgentLaunchDialog {...props} open />);
    expect(picker().textContent).toContain("Claude Fixed");

    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    closePicker();
    expect(picker().textContent).toContain("Codex A");

    rerender(<AgentLaunchDialog {...props} open={false} />);
    rerender(<AgentLaunchDialog {...props} open />);
    expect(picker().textContent).toContain("Claude Fixed");
  });

  test("submits the Fast choice the picker offered", () => {
    const { onConfirm } = renderDialog({ kind: "create-script", targetBranch: undefined });

    openPicker();
    const speed = screen.getByRole("group", { name: "Speed mode", hidden: true });
    fireEvent.click(within(speed).getByRole("menuitemradio", { name: /Fast/, hidden: true }));
    closePicker();

    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ fastMode: true }));
  });

  test("opens on the configured speed and submits it untouched", () => {
    const { onConfirm } = renderDialog({
      kind: "create-script",
      targetBranch: undefined,
      preferredFastModes: { claude: true },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ fastMode: true }));
  });

  test("suppresses a configured speed on a model that has no speed axis", () => {
    // The picker hides the control for such a model, so submitting a Fast the
    // user could not see or change would launch something they never chose.
    const { onConfirm } = renderDialog({
      kind: "create-script",
      targetBranch: undefined,
      preferredModels: { claude: "claude-fixed" },
      preferredFastModes: { claude: true },
    });

    expect(screen.queryByRole("group", { name: "Speed mode", hidden: true })).toBe(null);
    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ fastMode: undefined }));
  });

  test("keeps an in-progress choice when the catalogue is refreshed while open", () => {
    const { props, rerender } = renderDialog();

    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "codex models" }));
    closePicker();
    expect(picker().textContent).toContain("Codex A");

    rerender(<AgentLaunchDialog {...props} catalog={structuredClone(catalog)} />);

    expect(picker().textContent).toContain("Codex A");
  });
});
