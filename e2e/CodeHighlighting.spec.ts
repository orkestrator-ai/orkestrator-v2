import { expect, test, type Page } from "@playwright/test";

/**
 * The transcript highlighter's worker fetches each grammar the first time a
 * block in that language asks for it (network-bytes ticket 2023): the
 * fixture build uses the renderer's `worker: { format: "es" }`.
 */

const grammar = (language: string) =>
  new RegExp(`/(?:assets/)?${language}(?:-[\\w-]+)?\\.m?js(?:\\?|$)`);

function grammarRequests(page: Page) {
  const urls: string[] = [];
  page.on("request", (request) => urls.push(new URL(request.url()).pathname));
  return (language: string) => urls.filter((url) => grammar(language).test(url)).length;
}

const block = (page: Page, text: string) =>
  page.locator("pre[data-rich-code-body]").filter({ hasText: text });

/** Coloured token spans inside the block, beyond the plain line spans. */
async function tokenSpans(page: Page, text: string) {
  return block(page, text).locator("[data-code-line] > span[style*='color']").count();
}

test("a code block in a language not loaded yet is highlighted once its grammar arrives", async ({
  page,
}) => {
  const requests = grammarRequests(page);
  await page.goto("/code-highlighting");

  await expect(block(page, "def greet")).toHaveAttribute("data-highlight-status", "ready");
  expect(await tokenSpans(page, "def greet")).toBeGreaterThan(2);
  expect(requests("python")).toBe(1);
  expect(requests("rust")).toBe(0);

  await page.getByRole("button", { name: "Add a Rust block" }).click();
  await expect(block(page, "fn main")).toHaveAttribute("data-highlight-status", "ready");
  expect(await tokenSpans(page, "fn main")).toBeGreaterThan(2);
  expect(requests("rust")).toBe(1);
  expect(requests("python")).toBe(1);
});

test("a grammar that fails to load leaves the block as plain text", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/code-highlighting");
  await expect(block(page, "def greet")).toHaveAttribute("data-highlight-status", "ready");

  // Fails inside the worker's `import()`, as a dropped connection would.
  await page.route(grammar("go"), (route) => route.abort("connectionfailed"));
  await page.getByRole("button", { name: "Add a Go block" }).click();
  const go = block(page, "package main");
  await expect(go).toHaveAttribute("data-highlight-status", "error");
  await expect(go).toHaveText(["package main", "", "func main() {}"].join("\n"));
  expect(await tokenSpans(page, "package main")).toBe(0);
  // The worker survives: the first block keeps its colours.
  expect(await tokenSpans(page, "def greet")).toBeGreaterThan(2);
  expect(errors).toEqual([]);
});
