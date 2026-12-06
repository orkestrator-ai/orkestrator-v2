/**
 * Shared-component grouping end to end without an Electron window (to-do
 * 8339, retired; docs/architecture/web-page-annotations.md, "Shared-component
 * groups"): the documented Vite 8 app served by a real Vite dev server, read
 * in real headless Chromium by the desktop's own anchor script, parsed by the
 * desktop's capture parser, then saved, grouped, reloaded and prepared as one
 * request by the real backend service. No agent runs: prepare compiles the
 * brief and stops.
 *
 * The same `ViteSave` component rendered on two routes forms one group; a
 * widget injected as HTML under a stamped layout on both routes (its only
 * hint is an ancestor's) forms none.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import type { WebAnnotation, WebAnnotationSourceHint } from "@orkestrator/protocol/web-annotations";
import {
  fixtureCaptureInput,
  fixtureDestination,
  fixturePage,
} from "@orkestrator/protocol/testing/web-annotations-fixtures";
import { browserPreviewAnchorKitSource } from "../electron/browser-preview-anchor-script";
import { parseSourceHints } from "../electron/browser-preview-capture-parse";
import { compileWebAnnotationBrief } from "../../backend/src/core/web-annotations/brief";
import { webAnnotationComponentKey } from "../../backend/src/core/web-annotations/component-groups";
import type { DispatchEnvironment } from "../../backend/src/core/web-annotations/contracts";
import {
  ENV_A,
  createHarness,
  type ServiceHarness,
} from "../../backend/src/core/web-annotations/test-support";
import { VITE_APP, linkViteApp, writeViteApp } from "./source-hint-emitter-vite-app";

// CI's test job installs no Playwright browsers; use whichever Chromium is present.
const CHROMIUM = [
  chromium.executablePath(),
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((candidate) => existsSync(candidate));

/** Serves the app with Vite's API on a port the OS picks, and prints it. */
const SERVE = `import { createServer } from "vite";
const root = new URL("./web/", import.meta.url).pathname;
const server = await createServer({
  root,
  configFile: root + "vite.config.js",
  server: { host: "127.0.0.1", port: 0, strictPort: true, hmr: false },
  logLevel: "error",
});
await server.listen();
const address = server.httpServer.address();
console.log("READY http://127.0.0.1:" + address.port);
process.on("SIGTERM", () => void server.close().then(() => process.exit(0)));
`;

let workspace = "";
let vite: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
let origin = "";
let browser: Browser | null = null;
let harness: ServiceHarness | null = null;

async function startVite(): Promise<string> {
  await writeFile(path.join(workspace, "annotation-vite/serve.mjs"), SERVE);
  const { BABEL_ENV: _babelEnv, ...inherited } = process.env;
  vite = Bun.spawn([process.execPath, path.join(workspace, "annotation-vite/serve.mjs")], {
    cwd: path.join(workspace, "annotation-vite"),
    stdin: "ignore",
    // Babel reads an unset NODE_ENV as development, as a developer's shell leaves it.
    env: { ...inherited, NODE_ENV: "development" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = vite.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    output += decoder.decode(value);
    const ready = /READY (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
    if (ready) {
      reader.releaseLock();
      return ready[1]!;
    }
  }
  throw new Error(`Vite did not start: ${output}\n${await new Response(vite.stderr).text()}`);
}

/** What the desktop captures for `selector` on `route`, parsed as the desktop parses it. */
async function capturedHints(route: string, selector: string): Promise<WebAnnotationSourceHint[]> {
  const page = await browser!.newPage();
  try {
    await page.goto(`${origin}${route}`);
    await page.waitForSelector(VITE_APP.selector, { timeout: 30_000 });
    const raw = await page.evaluate(
      `(${browserPreviewAnchorKitSource()})().describeElement(document.querySelector(${JSON.stringify(selector)})).evidence.sourceHints ?? []`,
    );
    return parseSourceHints(raw) ?? [];
  } finally {
    await page.close();
  }
}

let operation = 0;
async function save(route: string, hints: WebAnnotationSourceHint[]): Promise<WebAnnotation> {
  const base = fixtureCaptureInput("element");
  const receipt = await harness!.service.create({
    environmentId: ENV_A,
    operationId: `op-vite-group-${++operation}`,
    capture: {
      ...base,
      page: { ...fixturePage, route, displayUrl: `http://localhost:5173${route}`, title: route },
      evidence: { ...base.evidence!, sourceHints: hints },
    },
    body: `Align the control on ${route}.`,
  });
  return (await harness!.service.get(ENV_A, receipt.annotationId)).annotation;
}

const describeWithChromium = CHROMIUM ? describe : describe.skip;

describeWithChromium("shared components from a real Vite dev server (to-do 8339, retired)", () => {
  beforeAll(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), "source-hint-groups-"));
    await writeViteApp(workspace);
    await linkViteApp(workspace);
    origin = await startVite();
    browser = await chromium.launch({ executablePath: CHROMIUM, headless: true });
    harness = await createHarness({ compileBrief: compileWebAnnotationBrief });
    harness.host.environments.set(ENV_A, {
      id: ENV_A,
      environmentType: "local",
      worktreePath: workspace,
      containerId: null,
    });
    // The backend's check, against this workspace's real files.
    (harness.dispatch as { checkWorkspacePaths?: unknown }).checkWorkspacePaths = async (
      _environment: DispatchEnvironment,
      paths: readonly string[],
    ) =>
      paths.map((relative) => ({
        path: relative,
        status: existsSync(path.join(workspace, relative)) ? "exists" : "missing",
      }));
  }, 90_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    if (vite) {
      vite.kill("SIGTERM");
      await vite.exited;
    }
    await harness?.cleanup();
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });

  test("one component on two pages groups; HTML under a stamped layout never does", async () => {
    const settingsSave = await capturedHints("/", VITE_APP.selector);
    const profileSave = await capturedHints(VITE_APP.profileRoute, VITE_APP.selector);
    const settingsRaw = await capturedHints("/", VITE_APP.rawSelector);
    const profileRaw = await capturedHints(VITE_APP.profileRoute, VITE_APP.rawSelector);
    const sameLayoutRaw = await capturedHints(VITE_APP.sameLayoutRoute, VITE_APP.rawSelector);
    const unverified = <T extends object>(hint: T) => ({ ...hint, verified: false });
    expect(settingsSave).toEqual(VITE_APP.candidates.map(unverified));
    expect(profileSave).toEqual([VITE_APP.candidates[0], VITE_APP.profileAncestor].map(unverified));
    // The injected widget carries only its host's hint, as an ancestor.
    expect(settingsRaw.map((hint) => hint.placement)).toEqual(["ancestor"]);
    expect(sameLayoutRaw).toEqual(settingsRaw);
    expect(profileRaw.map((hint) => [hint.path, hint.placement])).toEqual([
      [VITE_APP.profileAncestor.path, "ancestor"],
    ]);

    const a = await save("/", settingsSave);
    const b = await save(VITE_APP.profileRoute, profileSave);
    const rawA = await save("/", settingsRaw);
    const rawB = await save(VITE_APP.profileRoute, profileRaw);
    const rawSameLayout = await save(VITE_APP.sameLayoutRoute, sameLayoutRaw);
    const save0 = VITE_APP.candidates[0];
    const key = webAnnotationComponentKey(save0.path, save0.component);
    expect(a.component).toEqual({
      key,
      path: save0.path,
      name: save0.component,
      producer: save0.producer,
      line: save0.line,
    });
    expect(b.component?.key).toBe(key);
    expect(rawA.component).toBeUndefined();
    expect(rawB.component).toBeUndefined();
    expect(rawSameLayout.component).toBeUndefined();

    const read = async () => {
      const groups = await harness!.service.componentGroups({ environmentId: ENV_A });
      return groups.groups.map(({ key, name, notes, pages }) => ({ key, name, notes, pages }));
    };
    expect(await read()).toEqual([{ key, name: "ViteSave", notes: 2, pages: 2 }]);
    // Reloaded from storage by a new backend, the group and its members are unchanged.
    await harness!.restart();
    expect(await read()).toEqual([{ key, name: "ViteSave", notes: 2, pages: 2 }]);
    const members = await harness!.service.list({
      environmentId: ENV_A,
      filter: { componentKey: key },
    });
    expect(members.items.map((item) => item.id).sort()).toEqual([a.id, b.id].sort());

    // The group's preselection prepares as one shared-component request; nothing is sent.
    const lookup = await harness!.service.componentGroups({
      environmentId: ENV_A,
      key,
      select: true,
    });
    expect(lookup.selection?.eligiblePages).toBe(2);
    const preparation = await harness!.service.prepare({
      environmentId: ENV_A,
      operation: "implement",
      destination: fixtureDestination,
      annotations: lookup.selection!.items.map((item) => ({
        annotationId: item.id,
        expectedContentRevision: item.contentRevision,
        expectedCaptureId: item.currentCaptureId,
      })),
      instruction: "",
      sharedComponent: { source: "source-hint", key },
    });
    expect(preparation.sharedComponent).toEqual({ source: "source-hint", key });
    expect(preparation.briefPreview).toContain("## Shared component");
    expect(preparation.briefPreview).toContain(VITE_APP.profileRoute);
    expect(harness!.dispatch.published).toHaveLength(0);
  }, 60_000);
});
