import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import type { DemonstrationSpec } from "@orkestrator/protocol/rich-interactions";
import type { KindProps } from "../shared";
import { DemonstrationCard } from "./ComposedRequestCards";

afterEach(cleanup);

test.each([
  [12_500, "12.5 s"],
  [59_970, "1m 0s"],
  [125_000, "2m 5s"],
])("shows a demonstration of %p ms as %p", (durationMs, expected) => {
  const { container } = renderDemonstration({ durationMs });
  expect(container.textContent).toContain(`(https://demo.example) · ${expected} · `);
});

test("shows each step's time in the same style as the total", () => {
  const { container } = renderDemonstration({
    durationMs: 125_000,
    steps: [12_500, 95_000].map((offsetMs, index) => ({
      stepId: `step-${index}`,
      offsetMs,
      documentSegment: 1,
      action: "click",
      captureRefs: [],
    })),
  });
  const steps = [...container.querySelectorAll("li")].map((step) => step.textContent?.trim());
  expect(steps).toEqual(["1. 12.5s click", "2. 1m 35s click"]);
});

function renderDemonstration(overrides: Partial<DemonstrationSpec>) {
  const spec: DemonstrationSpec = {
    traceId: "trace",
    revision: 1,
    service: { label: "Demo", origin: "https://demo.example" },
    startedAt: "2026-09-08T20:00:00.000Z",
    durationMs: 0,
    steps: [],
    gaps: [],
    stopReason: "user",
    ...overrides,
  };
  const props = { view: { receipts: [] }, spec } as unknown as KindProps<DemonstrationSpec>;
  return render(<DemonstrationCard {...props} />);
}
