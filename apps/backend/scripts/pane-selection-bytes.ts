/**
 * network-bytes 2013: what one tab click costs on the wire, before and after.
 *
 *   mise exec -- bun apps/backend/scripts/pane-selection-bytes.ts [--tabs 8] [--json]
 *
 * A real `StorageService` in a temporary directory and the real command
 * handlers. The layout is two panes holding `--tabs` content-free tabs of the
 * common kinds (agent, terminal, file, browser with a short history). "Before"
 * is what a click sent before 2013: `apply_pane_layout_intent` with the base
 * and the desired layout, its whole-layout answer, then the `get_pane_layout`
 * read the client made on its own echo. "After" is
 * `apply_pane_layout_selection` and its answer; the echo names the revision the
 * client holds, so it reads nothing. Sizes are the JSON request arguments plus
 * the JSON answer; nothing here touches a real data directory or network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { createCommandRegistry } from "../src/core/commands/registry.js";
import type { CommandContext } from "../src/core/commands/context.js";
import { createEnvironment, StorageService } from "../src/core/storage/service.js";
import { BackendRuntime } from "../src/core/backend-runtime.js";

function option(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  if (!Number.isSafeInteger(value) || value < 2) throw new Error(`--${name} must be at least 2`);
  return value;
}

const TABS = option("tabs", 8);

function tab(index: number): Record<string, unknown> {
  const id = `tab-${index}-${"0".repeat(24)}`;
  switch (index % 4) {
    case 0:
      return {
        id,
        type: "agent-native",
        title: `Agent ${index}`,
        nativeAgentData: { agent: "claude", logicalSessionKey: `env-1:${id}` },
      };
    case 1:
      return { id, type: "plain", title: `Terminal ${index}` };
    case 2:
      return { id, type: "file", title: `file-${index}.ts`, filePath: `src/lib/file-${index}.ts` };
    default:
      return {
        id,
        type: "browser",
        title: "Preview",
        browserData: {
          url: "http://localhost:3000/page",
          history: ["http://localhost:3000/", "http://localhost:3000/page"],
          historyIndex: 1,
        },
      };
  }
}

function layout(activeIndex: number) {
  const tabs = Array.from({ length: TABS }, (_, index) => tab(index));
  const half = Math.ceil(TABS / 2);
  const left = tabs.slice(0, half);
  const right = tabs.slice(half);
  return {
    version: PANE_LAYOUT_VERSION,
    containerId: null,
    activePaneId: "pane-left",
    root: {
      kind: "split",
      id: "split-root",
      direction: "horizontal",
      sizes: [50, 50],
      children: [
        { kind: "leaf", id: "pane-left", tabs: left, activeTabId: left[activeIndex]!.id },
        { kind: "leaf", id: "pane-right", tabs: right, activeTabId: right[0]?.id ?? null },
      ],
    },
  };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function main() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-2013-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  const runtime = new BackendRuntime({ emit: () => undefined });
  const commands = createCommandRegistry({});
  const context = { emit: () => undefined, storage, runtime } as unknown as CommandContext;
  const invoke = async (command: string, args: Record<string, unknown>) =>
    await commands.get(command)!(args, context);
  try {
    const environment = createEnvironment("p1", { environmentType: "local" });
    await storage.addEnvironment(environment);
    const environmentId = environment.id;
    const base = layout(0);
    const saved = (await invoke("save_pane_layout", {
      environmentId,
      layout: base,
      expectedRevision: 0,
    })) as { revision: number };

    // Before: both layouts out, the whole layout back, then the echo read.
    const desired = layout(1);
    const intentArgs = {
      environmentId,
      baseLayout: base,
      desiredLayout: desired,
      selectionIntent: { activeTabIds: { "pane-left": desired.root.children[0]!.activeTabId } },
    };
    const intentAnswer = (await invoke("apply_pane_layout_intent", intentArgs)) as {
      revision: number;
    };
    const readArgs = { environmentId };
    const readAnswer = await invoke("get_pane_layout", readArgs);
    const before = {
      intentRequest: bytes(intentArgs),
      intentAnswer: bytes(intentAnswer),
      echoReadRequest: bytes(readArgs),
      echoReadAnswer: bytes(readAnswer),
    };

    // After: the selection against the revision just saved, the revision back.
    const selectionArgs = {
      environmentId,
      baseRevision: intentAnswer.revision,
      containerId: null,
      activeTabIds: { "pane-left": base.root.children[0]!.activeTabId },
    };
    const selectionAnswer = await invoke("apply_pane_layout_selection", selectionArgs);
    const after = {
      selectionRequest: bytes(selectionArgs),
      selectionAnswer: bytes(selectionAnswer),
    };
    const result = {
      tabs: TABS,
      layoutBytes: bytes(base),
      initialRevision: saved.revision,
      before: { ...before, total: Object.values(before).reduce((sum, value) => sum + value, 0) },
      after: { ...after, total: Object.values(after).reduce((sum, value) => sum + value, 0) },
    };
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`${TABS} tabs in two panes; one layout is ${result.layoutBytes} B`);
    console.log(`before: ${result.before.total} B (${JSON.stringify(before)})`);
    console.log(`after: ${result.after.total} B (${JSON.stringify(after)})`);
  } finally {
    runtime.shutdown();
    await runtime.terminals.history.settled();
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

await main();
