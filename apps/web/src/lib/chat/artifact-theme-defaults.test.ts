import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  artifactDocumentBaseStyle,
  artifactThemeDefaults,
} from "@orkestrator/protocol/artifact-theme-defaults";

import {
  ARTIFACT_THEME_TOKEN_SOURCES,
  readStaticHtmlThemeTokens,
  sanitizeArtifactThemeTokenValue,
} from "./artifact-theme";

const css = await Bun.file(path.resolve(import.meta.dir, "../../index.css")).text();
const declared = (property: string) =>
  new RegExp(`^\\s*${property}:\\s*([^;]+);`, "m").exec(css)?.[1]?.trim() ?? "";

describe("artifact theme defaults", () => {
  test("the dark defaults are exactly what the application sends a frame", () => {
    expect(artifactThemeDefaults("dark")).toEqual(readStaticHtmlThemeTokens("dark", declared));
  });

  test("both appearances define every token, with values a frame accepts", () => {
    const dark = artifactThemeDefaults("dark");
    const light = artifactThemeDefaults("light");
    expect(Object.keys(light)).toEqual(Object.keys(dark));
    for (const name of Object.keys(ARTIFACT_THEME_TOKEN_SOURCES)) expect(dark).toHaveProperty(name);
    for (const value of [...Object.values(dark), ...Object.values(light)])
      expect(sanitizeArtifactThemeTokenValue(value)).toBe(value);
    // The preview paints the page background from this value, so it must be plain hex.
    for (const tokens of [dark, light])
      expect(tokens["--ork-background"]).toMatch(/^#[0-9a-f]{6}$/i);
  });

  test("the base style cannot end its element and never outranks an authored rule", () => {
    const style = artifactDocumentBaseStyle();
    expect(style).not.toContain("<");
    const selectors = Array.from(style.matchAll(/(?:^|\})([^{]+)\{/g), (match) => match[1]!);
    expect(selectors.length).toBeGreaterThan(3);
    for (const selector of selectors) expect(selector).toMatch(/^:where\(.+\)$/);
  });
});
