import { afterEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { ARTIFACT_FRAME_CHANNEL } from "@orkestrator/protocol/artifact-frame-channel";
import {
  NETWORK_PROBE_TIMEOUT_MS,
  resetArtifactNetworkBlock,
  useArtifactNetworkBlock,
} from "./artifact-network-block";

const ORIGIN = "http://localhost:9999";
const VERDICT = { channel: ARTIFACT_FRAME_CHANNEL, v: 1, type: "network-block", enforced: true };

function Block({ origin = ORIGIN }: { origin?: string | null }) {
  return <output>{useArtifactNetworkBlock(origin)}</output>;
}
const shown = () => screen.getAllByRole("status").map((element) => element.textContent);
const probes = () => Array.from(document.querySelectorAll<HTMLIFrameElement>("body > iframe"));

/** happy-dom loads no cross-origin frame; stand in for the probe's window. */
function answer(
  data: unknown,
  { origin = "null", source }: { origin?: string; source?: unknown } = {},
) {
  const frame = probes()[0]!;
  if (!frame.contentWindow || !Object.hasOwn(frame, "contentWindow"))
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: { id: "probe" } });
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin,
        source: (source ?? frame.contentWindow) as Window,
      }),
    );
  });
}

afterEach(() => {
  cleanup();
  resetArtifactNetworkBlock();
  jest.useRealTimers();
});

describe("useArtifactNetworkBlock", () => {
  test("asks the browser once per content origin and remembers the answer", () => {
    render(
      <>
        <Block />
        <Block />
      </>,
    );
    expect(shown()).toEqual(["checking", "checking"]);
    expect(probes().map((frame) => [frame.src, frame.getAttribute("sandbox")])).toEqual([
      [`${ORIGIN}/p`, "allow-scripts"],
    ]);
    answer(VERDICT);
    expect(shown()).toEqual(["enforced", "enforced"]);
    expect(probes()).toEqual([]);
    cleanup();
    render(<Block />);
    expect(shown()).toEqual(["enforced"]);
    expect(probes()).toEqual([]);
  });

  test("believes only the probe's own window, opaque origin and exact message", () => {
    render(<Block />);
    answer(VERDICT, { source: window });
    answer(VERDICT, { origin: ORIGIN });
    answer({ ...VERDICT, extra: 1 });
    answer({ ...VERDICT, enforced: "yes" });
    answer({ ...VERDICT, type: "ready" });
    expect(shown()).toEqual(["checking"]);
    answer({ ...VERDICT, enforced: false });
    expect(shown()).toEqual(["not-enforced"]);
  });

  test("no answer counts as not enforced, and the next page asks again", () => {
    jest.useFakeTimers();
    render(<Block />);
    act(() => {
      jest.advanceTimersByTime(NETWORK_PROBE_TIMEOUT_MS);
    });
    expect(shown()).toEqual(["not-enforced"]);
    expect(probes()).toEqual([]);
    render(<Block />);
    // The rows already showing the note keep it while the browser is asked again.
    expect(shown()).toEqual(["not-enforced", "not-enforced"]);
    answer(VERDICT);
    expect(shown()).toEqual(["enforced", "enforced"]);
  });

  test("the desktop app asks for the sign its engine gives", () => {
    const agent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Chrome/156.0.0.0 Electron/45.8.2",
    });
    try {
      render(<Block />);
      expect(probes()[0]!.src).toBe(`${ORIGIN}/p#request-only`);
    } finally {
      if (agent) Object.defineProperty(navigator, "userAgent", agent);
      else Reflect.deleteProperty(navigator, "userAgent");
    }
  });

  test("asks nothing without an origin", () => {
    render(<Block origin={null} />);
    expect(shown()).toEqual(["checking"]);
    expect(probes()).toEqual([]);
  });
});
