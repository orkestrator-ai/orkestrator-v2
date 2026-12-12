import { expect, test } from "bun:test";
import webPackage from "../../package.json";
import { BUNDLED_VERSION_META, bundledVersionPlugin } from "../../vite-plugin-bundled-version";
import { BUNDLED_VERSION_META as READ_META } from "./app-version";

const tags = (version?: string) =>
  (bundledVersionPlugin({ version }).transformIndexHtml as () => unknown)();

test("writes the package version into index.html as a meta tag", () => {
  expect(tags()).toEqual([
    {
      tag: "meta",
      attrs: { name: BUNDLED_VERSION_META, content: webPackage.version },
      injectTo: "head",
    },
  ]);
  expect(tags("9.8.7-beta.1")).toEqual([
    expect.objectContaining({ attrs: { name: BUNDLED_VERSION_META, content: "9.8.7-beta.1" } }),
  ]);
});

test("writes the tag under the name app-version.ts reads", () => {
  expect(BUNDLED_VERSION_META).toBe(READ_META);
});

test("refuses a version that is not a plain version string", () => {
  expect(() => bundledVersionPlugin({ version: '1.0.0"><script>' })).toThrow("unexpected version");
  expect(() => bundledVersionPlugin({ version: "" })).toThrow("unexpected version");
});
