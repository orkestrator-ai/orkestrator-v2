import { expect, test } from "@playwright/test";

test("environment chat switches hints at the mobile breakpoint without losing a draft", async ({
  page,
}) => {
  await page.goto("/native-held-send");
  const input = page.getByRole("textbox", { name: "Message Codex" });
  const hint = page.locator("[data-native-compose-placeholder]");
  await page.setViewportSize({ width: 768, height: 844 });
  await expect(hint).toHaveText("Message Codex");
  await input.fill("My draft");
  await page.setViewportSize({ width: 767, height: 844 });
  await expect(input).toHaveAttribute("aria-placeholder", "@ to mention, ! to run a command");
  await expect(input).toHaveText("My draft");
  await input.clear();
  await expect(hint).toHaveText("@ to mention, ! to run a command");
  await page.setViewportSize({ width: 768, height: 844 });
  await expect(hint).toHaveText("Message Codex");
});

test("a device code survives browser-open failure, environment switching and renderer reload without another login", async ({
  page,
}) => {
  await page.goto("/native-held-send");
  await page.getByRole("button", { name: "Require sign in" }).click();
  await page.getByRole("button", { name: "Sign in to Codex", exact: true }).click();
  const code = page.getByText("SAME-CODE", { exact: true });
  const link = page.getByRole("link", { name: "Open sign-in link" });
  await expect(code).toBeVisible();
  await expect(link).toHaveAttribute("href", "https://auth.example.test/device");
  await page.getByRole("button", { name: "Switch environment" }).click();
  await expect(code).toHaveCount(0);
  await page.getByRole("button", { name: "Return to conversation" }).click();
  await expect(code).toBeVisible();
  await page.reload();
  await expect(code).toBeVisible();
  await expect(link).toHaveAttribute("href", "https://auth.example.test/device");
  expect(await page.evaluate(() => sessionStorage.getItem("held-sign-in-count"))).toBe("1");
  // Account status continues to report the refused API key as signed in.
  // Polling must keep the replacement cancellable and the composer locked.
  const reads = Number(await page.evaluate(() => sessionStorage.getItem("held-auth-reads")));
  await expect
    .poll(async () => Number(await page.evaluate(() => sessionStorage.getItem("held-auth-reads"))))
    .toBeGreaterThan(reads);
  await expect(code).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sign in to Codex before sending", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Cancel sign-in" }).click();
  await expect(code).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("held-sign-in-cancelled"))).toBe("true");
  await page.getByRole("button", { name: "Sign in to Codex", exact: true }).click();
  await expect(code).toBeVisible();
  await page.getByRole("button", { name: "Complete sign in" }).click();
  await expect(code).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in to Codex", exact: true })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Message Codex" }).fill("Recovered draft");
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
});

test("a held send survives switching environments, dispatches once on return and stays settled after reload", async ({
  page,
}) => {
  await page.goto("/native-held-send");
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  await composer.fill("Send after reconnecting");
  await composer.press("Enter");
  await expect(page.getByText(/Connecting to Codex… your message sends/)).toBeVisible();
  await page.getByRole("button", { name: "Switch environment" }).click();
  await page.getByRole("button", { name: "Release session state" }).click();
  await page.getByRole("button", { name: "Return to conversation" }).click();
  await expect(composer).toBeEmpty();
  await expect(page.getByText(/your message sends as soon as the session is ready/)).toHaveCount(0);
  await page.getByRole("button", { name: "Read dispatch count" }).click();
  await expect(page.getByRole("status", { name: "Dispatch count" })).toHaveText("1");
  await page.reload();
  await expect(composer).toBeEmpty();
  await expect(page.getByRole("status", { name: "Dispatch count" })).toHaveText("1");
});

test("a held send refused by authentication retains its text and unsent feedback across remount", async ({
  page,
}) => {
  await page.goto("/native-held-send");
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  await composer.fill("Keep this draft");
  await composer.press("Enter");
  await expect(page.getByText(/Connecting to Codex… your message sends/)).toBeVisible();
  await page.getByRole("button", { name: "Require sign in" }).click();
  await expect(page.getByText("Sign in to Codex before sending. Nothing was sent.")).toBeVisible();
  await page.getByRole("button", { name: "Switch environment" }).click();
  await page.getByRole("button", { name: "Return to conversation" }).click();
  await expect(page.getByText("Sign in to Codex before sending. Nothing was sent.")).toBeVisible();
  await expect(composer).toHaveText("Keep this draft");
  await expect(page.getByText(/your message sends as soon as the session is ready/)).toHaveCount(0);
  await page.getByRole("button", { name: "Read dispatch count" }).click();
  await expect(page.getByRole("status", { name: "Dispatch count" })).toHaveText("0");
});

test("a busy send moves from the queue to the transcript while the environment is inactive", async ({
  page,
}) => {
  await page.goto("/native-held-send?busy");
  await page.getByRole("button", { name: "Release session state" }).click();
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  const text = "Check the latest build";
  const row = page.getByTestId("compose-queue-item");
  await composer.fill(text);
  await composer.press("Enter");
  await expect(row).toContainText(text);
  await expect(composer).toBeEmpty();
  await expect(page.getByText(text, { exact: true })).toHaveCount(1);
  await page.reload();
  await expect(row).toContainText(text);
  await page.getByRole("button", { name: "Switch environment" }).click();
  await page.getByRole("button", { name: "Deliver queued prompt" }).click();
  await page.getByRole("button", { name: "Return to conversation" }).click();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(composer).toBeEmpty();
  await expect(page.getByRole("status", { name: "Dispatch count" })).toHaveText("1");
});

test("the composer holds mail only while focused, releasing it across an environment switch", async ({
  page,
}) => {
  await page.goto("/native-held-send");
  const reports = async () =>
    JSON.parse(
      (await page.evaluate(() => sessionStorage.getItem("held-focus-reports"))) ?? "[]",
    ) as Array<{ editorId: string; sequence: number; draftKey: string | null }>;
  const latest = async () => (await reports()).at(-1)?.draftKey;
  const draftKey = `codex:held-environment:${encodeURIComponent("env-held-environment:held-tab")}`;

  const composer = page.getByRole("textbox", { name: "Message Codex" });
  await composer.click();
  // An empty composer holds nothing.
  expect(await reports()).toEqual([]);
  await composer.fill("Still typing");
  await expect.poll(latest).toBe(draftKey);

  // Leaving for another environment unmounts the tab and releases the hold.
  await page.getByRole("button", { name: "Switch environment" }).click();
  await expect.poll(latest).toBeNull();
  await page.getByRole("button", { name: "Return to conversation" }).click();
  await expect(composer).toHaveText("Still typing");
  // Moving focus off the composer releases it; the saved draft stays.
  await page.getByRole("button", { name: "Read dispatch count" }).click();
  await expect.poll(latest).toBeNull();
  await expect(composer).toHaveText("Still typing");

  // Focusing it again holds again; nothing was sent meanwhile.
  await composer.click();
  await expect.poll(latest).toBe(draftKey);
  await expect(page.getByRole("status", { name: "Dispatch count" })).toHaveText("0");
  // Each mounted editor reports in order, so a late report cannot undo a newer one.
  const byEditor = new Map<string, number[]>();
  for (const report of await reports()) {
    byEditor.set(report.editorId, [...(byEditor.get(report.editorId) ?? []), report.sequence]);
  }
  expect(byEditor.size).toBeGreaterThan(1);
  for (const sequences of Array.from(byEditor.values())) {
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  }
});
