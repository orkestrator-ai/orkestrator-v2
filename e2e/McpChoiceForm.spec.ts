import { expect, test } from "@playwright/test";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import {
  ANTIGRAVITY_QUESTION_FORM_SCHEMA,
  antigravityQuestionFormInteraction,
} from "@orkestrator/protocol/testing/antigravity-question-form";
import { isValidMcpFormContent } from "@orkestrator/protocol/mcp-elicitation-form";

// The real interaction card and application CSS, showing the ask_question
// form Antigravity sends over `elicitation/create` (a labelled single choice,
// a multi-select and their Other fields), from a deterministic snapshot.
test("Antigravity's choice form shows q2 before q10 and answers with native ids", async ({
  page,
}, info) => {
  const interaction = {
    ...antigravityQuestionFormInteraction(),
    sessionId: "agy-form",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 300_000,
  };
  let resolution: { action?: string; answer?: { answers: Array<{ freeText?: string }> } } = {};
  await page.route("**/__claude-test/snapshot?**", (route) =>
    route.fulfill({
      json: {
        activity: "waiting",
        snapshot: { version: 1, sessionId: "agy-form", revision: 1, requests: [interaction] },
      },
    }),
  );
  await page.route("**/__claude-test/resolve?**", async (route) => {
    resolution = route.request().postDataJSON();
    await route.fulfill({
      json: {
        result: "applied",
        interactionId: interaction.id,
        sessionId: interaction.sessionId,
        revision: 2,
      },
    });
  });
  await page.goto("/claude-interactions?session=agy-form");

  const fields = page.getByTestId("mcp-form-choice");
  await expect(fields).toHaveCount(2);
  await expect(fields.nth(0)).toHaveAttribute("data-field", "q2");
  await expect(fields.nth(1)).toHaveAttribute("data-field", "q10");
  const single = fields.nth(0);
  const multi = fields.nth(1);
  const [singleBounds, multiBounds] = [(await single.boundingBox())!, (await multi.boundingBox())!];
  if (info.project.name === "desktop-chromium") {
    // Side by side while the card is wide enough...
    expect(Math.abs(singleBounds.y - multiBounds.y)).toBeLessThan(2);
    expect(singleBounds.x + singleBounds.width).toBeLessThanOrEqual(multiBounds.x);
  } else {
    // ...and stacked, never clipped, on a phone.
    expect(singleBounds.y + singleBounds.height).toBeLessThanOrEqual(multiBounds.y);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await single.getByRole("button", { name: "SQLite" }).click();
  await multi.getByRole("button", { name: "Type checking" }).click();
  await multi.getByRole("button", { name: "Browser tests" }).click();
  await multi.getByRole("textbox", { name: /Other$/ }).fill("Only the smoke suite");
  await expect(single.getByRole("button", { name: "SQLite" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  const directory = path.resolve("output/visual-previews");
  await mkdir(directory, { recursive: true });
  await page.locator("main").screenshot({
    path: path.join(directory, `agy-choice-form-answered-${info.project.name}.png`),
  });

  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect.poll(() => resolution.action).toBe("answer");
  const content = JSON.parse(resolution.answer?.answers[0]?.freeText ?? "null");
  expect(content).toEqual({
    q2: "db-2",
    q10: ["chk-1", "chk-3"],
    q10_other: "Only the smoke suite",
  });
  expect(isValidMcpFormContent(ANTIGRAVITY_QUESTION_FORM_SCHEMA, content)).toBe(true);
});
