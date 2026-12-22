/**
 * A preview shows its author what the reader will see: the application's dark
 * theme at the reply's width, cropped to the page's own height, with the
 * page's errors in words. Real Chromium; skipped when none is found.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";

import { artifactThemeDefaults } from "@orkestrator/protocol/artifact-theme-defaults";
import { FRAME_CHANNEL_POLICY } from "@orkestrator/protocol/rich-content-policy";
import type { ArtifactProbeV1 } from "@orkestrator/protocol/transcript-artifacts";
import { DEFAULT_PREVIEW_PROFILE } from "@orkestrator/protocol/transcript-artifacts-validation";

import { resolveDesignChromiumPath } from "../design/index.js";
import type { PreviewCapture, PreviewJobResult } from "./contracts.js";
import { TranscriptInteractivePreparer } from "./interactive-prepare.js";
import { TranscriptPreviewRunner } from "./preview-runner.js";

const browserTest = resolveDesignChromiumPath() ? test : test.skip;
const TIMEOUT = 60_000;
const DARK = artifactThemeDefaults("dark");
const LIGHT = artifactThemeDefaults("light");
const preparer = new TranscriptInteractivePreparer({ frameAncestors: ["http://127.0.0.1:*"] });

let runner: TranscriptPreviewRunner;
let operation = 0;
beforeAll(() => {
  runner = new TranscriptPreviewRunner({ isolation: "process", allowProcessInteractive: true });
});
afterAll(async () => {
  await runner?.close();
});

const scope = () => ({
  environmentId: `env-f${++operation}`,
  conversationKey: "conv",
  operationId: `op_fidelity${String(operation).padStart(6, "0")}`,
});

async function previewStatic(body: string): Promise<PreviewJobResult> {
  const html = `<!doctype html><html><body>${body}</body></html>`;
  return runner.run(
    { kind: "html-static", html, profile: DEFAULT_PREVIEW_PROFILE },
    scope(),
    new AbortController().signal,
  );
}

async function previewInteractive(
  body: string,
  probes: ArtifactProbeV1[] = [],
  profile = DEFAULT_PREVIEW_PROFILE,
): Promise<PreviewJobResult> {
  const identity = { artifactId: "art_fidelity00001", revision: 1 };
  const result = await preparer.prepare({
    ...identity,
    html: `<!doctype html><html><body>${body}</body></html>`,
    dependencyIds: [],
    assets: [],
  });
  if (!result.ok) throw new Error(result.error.message);
  return runner.run(
    {
      kind: "html-interactive",
      preparedDocument: result.prepared.document,
      contentSecurityPolicy: result.prepared.contentSecurityPolicy,
      readinessNonce: result.prepared.readinessNonce,
      identity,
      profile,
      probes,
    },
    scope(),
    new AbortController().signal,
  );
}

function capturesOf(result: PreviewJobResult): PreviewCapture[] {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  if (!("captures" in result)) throw new Error("no captures");
  return result.captures;
}

/** Colour of the capture's top-left pixel; row 0 column 0 is unaffected by PNG filtering. */
function cornerColor(png: Uint8Array): string {
  const buffer = Buffer.from(png);
  const parts: Buffer[] = [];
  for (let at = 8; at < buffer.length;) {
    const length = buffer.readUInt32BE(at);
    if (buffer.toString("latin1", at + 4, at + 8) === "IDAT")
      parts.push(buffer.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  return `#${inflateSync(Buffer.concat(parts)).subarray(1, 4).toString("hex")}`;
}

const codes = (result: PreviewJobResult) => result.diagnostics.map((entry) => entry.code);

describe("preview fidelity", () => {
  browserTest(
    "a page that sets no background is captured on the application's, at its own height",
    async () => {
      const block = '<div style="height:200px;color:var(--ork-foreground)"></div>';
      for (const preview of [previewStatic, previewInteractive]) {
        const result = await preview(block);
        const [capture] = capturesOf(result);
        expect(cornerColor(capture!.png)).toBe(DARK["--ork-background"]!);
        expect({ width: capture!.width, height: capture!.height }).toEqual({
          width: DEFAULT_PREVIEW_PROFILE.viewport.width,
          height: 200,
        });
        expect(result.diagnostics).toEqual([]);
      }
    },
    TIMEOUT,
  );

  browserTest(
    "the theme is the frame's: it is not written into the verified static document",
    async () => {
      const result = await previewStatic('<p style="color:var(--ork-chart-1)">x</p>');
      if (!result.ok || result.kind !== "html-static") throw new Error("static preview failed");
      expect(result.effectiveHtml).toContain("var(--ork-chart-1)");
      expect(result.effectiveHtml).not.toContain("--ork-background");
      expect(result.effectiveHtml).not.toContain("color-scheme");
    },
    TIMEOUT,
  );

  browserTest(
    "an interactive page has the theme before its first script, and in its captures",
    async () => {
      const result = await previewInteractive(
        `<p data-artifact-test="early"></p><script>
          document.querySelector("p").textContent =
            getComputedStyle(document.documentElement).getPropertyValue("--ork-chart-1").trim();
        </script>`,
        [{ op: "expect-text", target: "early", equals: DARK["--ork-chart-1"]! }],
      );
      expect(capturesOf(result)).toHaveLength(2);
    },
    TIMEOUT,
  );

  browserTest(
    "a script that samples the theme once at startup draws in the profile's appearance",
    async () => {
      for (const [theme, tokens] of [
        ["light", LIGHT],
        ["dark", DARK],
      ] as const) {
        const result = await previewInteractive(
          `<p data-artifact-test="early"></p><script>
            const style = getComputedStyle(document.documentElement);
            document.querySelector("p").textContent = [
              style.colorScheme,
              style.getPropertyValue("--ork-foreground").trim(),
              style.getPropertyValue("--ork-chart-1").trim(),
            ].join(" ");
          </script>`,
          [
            {
              op: "expect-text",
              target: "early",
              equals: [theme, tokens["--ork-foreground"], tokens["--ork-chart-1"]].join(" "),
            },
          ],
          { ...DEFAULT_PREVIEW_PROFILE, theme },
        );
        expect(capturesOf(result)).toHaveLength(2);
      }
      // The two appearances differ, or the probe above proves nothing.
      expect(LIGHT["--ork-foreground"]).not.toBe(DARK["--ork-foreground"]);
    },
    TIMEOUT,
  );

  browserTest(
    "a static page is laid out as the transcript shows it: wide drawings shrink, long words wrap",
    async () => {
      // Both overflowed the preview alone, whose diagnostics then asked for a needless edit.
      const result = await previewStatic(
        `<svg width="1600" height="120" viewBox="0 0 1600 120"><rect width="1600" height="120"/></svg>
         <p style="margin:0">${"unbroken".repeat(60)}</p>`,
      );
      expect(result.diagnostics).toEqual([]);
      const [capture] = capturesOf(result);
      expect(capture!.width).toBe(DEFAULT_PREVIEW_PROFILE.viewport.width);
      // The label takes several lines below the drawing.
      expect(capture!.height).toBeGreaterThan(180);

      // Authored rules still win, and are still reported.
      const fixed = await previewStatic(
        '<svg style="max-width:none" width="1600" height="120"></svg>',
      );
      expect(codes(fixed)).toEqual(["wider_than_reply"]);
    },
    TIMEOUT,
  );

  browserTest(
    "a page that opens up during its probes is captured at both heights",
    async () => {
      const result = await previewInteractive(
        `<button data-artifact-test="open" style="height:40px;display:block">Open</button>
         <div id="more" style="height:160px"></div>
         <script>document.querySelector("button").onclick = () => {
           document.getElementById("more").style.height = "460px";
         };</script>`,
        [{ op: "click", target: "open" }],
      );
      expect(capturesOf(result).map((capture) => capture.height)).toEqual([200, 500]);
    },
    TIMEOUT,
  );

  browserTest(
    "says when a page cannot fit its frame",
    async () => {
      const follows = await previewInteractive(
        '<div style="height:100vh"></div><div style="height:60px"></div>',
      );
      expect(codes(follows)).toEqual(["height_follows_viewport"]);

      const tall = await previewStatic(
        '<div style="color:var(--ork-foreground);height:2400px;width:900px"></div>',
      );
      expect(codes(tall)).toEqual(["taller_than_inline", "wider_than_reply"]);
      expect(tall.diagnostics[0]!.message).toContain("2400 px");
      expect(capturesOf(tall)[0]!.height).toBe(FRAME_CHANNEL_POLICY.maxInlineHeight);
    },
    TIMEOUT,
  );

  browserTest(
    "returns the page's own errors, bounded and once each",
    async () => {
      const noisy = await previewInteractive(
        `<p>x</p><script>
          for (let i = 0; i < 3; i++) console.error("chart data is empty");
          for (let i = 0; i < 20; i++) console.error("problem " + i + "x".repeat(900));
        </script>`,
      );
      expect(noisy.ok).toBe(true);
      const reported = noisy.diagnostics.filter((entry) => entry.code === "console_error");
      expect(reported).toHaveLength(5);
      expect(reported[0]).toEqual({
        severity: "warning",
        code: "console_error",
        message: "chart data is empty",
      });
      for (const entry of reported) expect(entry.message.length).toBeLessThanOrEqual(400);

      const broken = await previewInteractive("<p>x</p><script>undefinedChart.draw()</script>");
      expect(broken.ok).toBe(false);
      expect(broken.diagnostics).toContainEqual({
        severity: "error",
        code: "uncaught_error",
        message: "ReferenceError: undefinedChart is not defined",
      });
    },
    TIMEOUT,
  );
});
