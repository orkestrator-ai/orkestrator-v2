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
  const spec: DemonstrationSpec = {
    traceId: "trace",
    revision: 1,
    service: { label: "Demo", origin: "https://demo.example" },
    startedAt: "2026-09-08T20:00:00.000Z",
    durationMs,
    steps: [],
    gaps: [],
    stopReason: "user",
  };
  const props = { view: { receipts: [] }, spec } as unknown as KindProps<DemonstrationSpec>;
  const { container } = render(<DemonstrationCard {...props} />);
  expect(container.textContent).toContain(`(https://demo.example) · ${expected} · `);
});
