import { describe, expect, test } from "bun:test";
import {
  formatEnvironmentLink,
  hasEnvironmentLinkScheme,
  parseEnvironmentLink,
} from "./environment-links";

const nodeId = "bk_Zm9v-bar";
const environmentId = "5ea821ba-c0d2-4b88-bcc7-024874f8aaed";
const base = `orkestrator-environment://${nodeId}/${environmentId}`;

describe("environment links", () => {
  test("name a machine and an environment, and optionally a tab", () => {
    expect(formatEnvironmentLink({ nodeId, environmentId })).toBe(base);
    expect(parseEnvironmentLink(base)).toEqual({ nodeId, environmentId } as never);
    expect(formatEnvironmentLink({ nodeId, environmentId, tabId: "startup-agent" })).toBe(
      `${base}/startup-agent`,
    );
  });

  test.each([
    "multi-review:review-1",
    "file:/src/a (b).ts",
    "a|b]c*d'e!f",
    "100%",
    "naïve ✅",
    "..",
  ])("a tab ID survives the round trip and Markdown: %s", (tabId) => {
    const link = formatEnvironmentLink({ nodeId, environmentId, tabId })!;
    // Nothing that ends a link destination or a table cell.
    expect(link).not.toMatch(/[\s()|[\]<>*!'\\]/);
    expect(parseEnvironmentLink(link)).toEqual({ nodeId, environmentId, tabId } as never);
  });

  test.each([
    ["no environment", `orkestrator-environment://${nodeId}`],
    ["empty environment", `orkestrator-environment://${nodeId}/`],
    ["no machine", `orkestrator-environment:///${environmentId}`],
    ["empty tab", `${base}/`],
    ["an extra segment", `${base}/tab/extra`],
    ["a query", `${base}?action=start`],
    ["a query after a tab", `${base}/tab?approve=1`],
    ["a fragment", `${base}#start`],
    ["a user and a port", `orkestrator-environment://me@${nodeId}:80/${environmentId}`],
    ["no authority", `orkestrator-environment:${nodeId}/${environmentId}`],
    ["another letter case", base.replace("orkestrator", "Orkestrator")],
    ["a path climbing out", `orkestrator-environment://${nodeId}/../${environmentId}`],
    ["an escaped slash in an ID", `orkestrator-environment://${nodeId}/a%2Fb`],
    ["a coordinator's runtime ID", `orkestrator-environment://${nodeId}/coordinator:c:v`],
    ["a broken escape", `${base}/%E0%A4%A`],
    ["an escaped control character", `${base}/tab%00`],
    ["an escaped newline", `${base}/tab%0Aid`],
    ["a text-direction override", `${base}/tab%E2%80%AE`],
    ["a leading space", ` ${base}`],
    ["an overlong environment", `orkestrator-environment://${nodeId}/${"e".repeat(129)}`],
    ["an overlong tab", `${base}/${"t".repeat(257)}`],
    ["an overlong address", `${base}/${"%41".repeat(400)}`],
    ["another scheme", `https://${nodeId}/${environmentId}`],
    ["a preview address", `orkestrator-preview://service/${nodeId}/${environmentId}`],
  ])("refuses %s", (_name, href) => {
    expect(parseEnvironmentLink(href)).toBeNull();
  });

  test("never formats an address it would refuse", () => {
    expect(formatEnvironmentLink({ nodeId: "", environmentId })).toBeNull();
    expect(formatEnvironmentLink({ nodeId, environmentId: "coordinator:c:v" })).toBeNull();
    for (const tabId of ["", "a\nb", "\ud800", "t".repeat(257), "✅".repeat(200)]) {
      expect(formatEnvironmentLink({ nodeId, environmentId, tabId })).toBeNull();
    }
  });

  test("recognises its scheme on addresses it refuses, and no other scheme", () => {
    expect(hasEnvironmentLinkScheme(`${base}?x`)).toBe(true);
    expect(hasEnvironmentLinkScheme("ORKESTRATOR-ENVIRONMENT:x")).toBe(true);
    expect(hasEnvironmentLinkScheme("orkestrator-environments://a/b")).toBe(false);
    expect(hasEnvironmentLinkScheme("orkestrator-preview://a/b")).toBe(false);
    expect(hasEnvironmentLinkScheme("")).toBe(false);
  });
});
