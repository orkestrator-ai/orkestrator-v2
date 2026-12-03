/**
 * The information panel's share of the provider-neutral shapes: coded runtime
 * notices titled the same for every provider, rate-limit counts and
 * retry-after, and sub-agent spend. Absent fields leave the panel as it was.
 */
import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { AgentRuntimePanel, UsagePanel } from "./AgentInfoButton.panels";

afterEach(cleanup);

test("a coded runtime notice leads with the shared title", () => {
  const { container } = render(
    <AgentRuntimePanel
      providerLabel="Cursor"
      runtime={{
        notices: [
          {
            message: "github, linear",
            code: "config-not-applied",
            severity: "warning",
            source: "provider",
          },
          { message: "Uncoded notice", severity: "info", source: "bridge" },
        ],
      }}
    />,
  );
  expect(screen.getByText("Configuration not applied")).toBeTruthy();
  expect(container.querySelector("[data-notice-code='config-not-applied']")).toBeTruthy();
  // An uncoded notice is its message alone.
  expect(screen.getByRole("button", { name: "Show details for Uncoded notice" }).textContent).toBe(
    "Uncoded notice",
  );
});

test("a rate limit shows its quota, what is left, its reset and the retry-after", () => {
  render(
    <UsagePanel
      usage={undefined}
      modelId="model"
      rateLimits={[
        {
          label: "Requests per minute",
          limit: 500,
          remaining: 25,
          retryAfterMs: 45_000,
          resetsAt: "2099-01-01T00:00:00.000Z",
        },
      ]}
    />,
  );
  const account = within(screen.getByRole("region", { name: "Account usage" }));
  expect(account.getByText("Requests per minute")).toBeTruthy();
  // Counts without a percentage still fill the bar.
  expect(account.getByText("95% used")).toBeTruthy();
  expect(account.getByText("Quota")).toBeTruthy();
  expect(account.getByText("500")).toBeTruthy();
  expect(account.getByText("Remaining")).toBeTruthy();
  expect(account.getByText("25")).toBeTruthy();
  expect(account.getByText("Retry after")).toBeTruthy();
  expect(account.getByText("45 s")).toBeTruthy();
  expect(account.getByText(/^Resets /)).toBeTruthy();
});

test("a rate limit without the new counts reads as before", () => {
  render(<UsagePanel usage={undefined} modelId="model" rateLimits={[{ label: "Daily" }]} />);
  const account = within(screen.getByRole("region", { name: "Account usage" }));
  expect(account.getByText("Available")).toBeTruthy();
  expect(account.queryByText("Quota") === null).toBe(true);
  expect(account.queryByText("Retry after") === null).toBe(true);
});

test("sub-agent spend is shown when the actual last turn reports it", () => {
  render(
    <UsagePanel
      usage={{
        usedTokens: 10_000,
        costUsd: 1.2,
        turns: [
          { turnId: "t1", subagentCostUsd: 0.1 },
          { turnId: "t2", subagentCostUsd: 0.42, subagentTokens: { input: 12_300, output: 4_100 } },
        ],
      }}
      modelId="model"
    />,
  );
  expect(screen.getByText("Sub-agents")).toBeTruthy();
  expect(screen.getByText("$0.42")).toBeTruthy();
  expect(screen.getByText("last turn · 12k in / 4.1k out")).toBeTruthy();
});

test("no last-turn sub-agent metric when only an older turn attributes spend", () => {
  render(
    <UsagePanel
      usage={{
        usedTokens: 1,
        turns: [
          { turnId: "t0", subagentCostUsd: 0.42 },
          { turnId: "t1", costUsd: 1 },
        ],
      }}
      modelId="m"
    />,
  );
  expect(screen.queryByText("Sub-agents") === null).toBe(true);
});
