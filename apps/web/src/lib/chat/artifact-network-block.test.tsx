import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { clearProtectedRichContent } from "@/lib/chat/rich-content-reset";
import { ARTIFACT_FRAME_CHANNEL } from "@orkestrator/protocol/artifact-frame-channel";
import {
  NETWORK_PROBE_TIMEOUT_MS,
  resetArtifactNetworkBlock,
  useArtifactNetworkBlock,
  useSessionNetworkBlock,
} from "./artifact-network-block";

const ORIGIN = "http://localhost:9999";
const VERDICT = { channel: ARTIFACT_FRAME_CHANNEL, v: 1, type: "network-block", enforced: true };

function Block({ origin = ORIGIN, onSilent }: { origin?: string | null; onSilent?: () => void }) {
  return <output>{useArtifactNetworkBlock(origin, onSilent)}</output>;
}
function Session({ origin = ORIGIN, generation }: { origin?: string; generation: string | null }) {
  return <output>{useSessionNetworkBlock(origin, generation)}</output>;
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

  test("an origin nobody answers on is reported once: the backend may have moved", () => {
    jest.useFakeTimers();
    const onSilent = mock(() => {});
    render(
      <>
        <Block onSilent={onSilent} />
        <Block onSilent={onSilent} />
      </>,
    );
    act(() => {
      jest.advanceTimersByTime(NETWORK_PROBE_TIMEOUT_MS);
    });
    expect(onSilent).toHaveBeenCalledTimes(1);
  });

  test("a replaced connection forgets the answers, and mounted rows ask again", () => {
    render(<Block />);
    answer(VERDICT);
    expect(shown()).toEqual(["enforced"]);
    act(() => clearProtectedRichContent("connection"));
    expect(shown()).toEqual(["checking"]);
    expect(probes()).toHaveLength(1);
    answer({ ...VERDICT, enforced: false });
    expect(shown()).toEqual(["not-enforced"]);
    // A probe still running then is replaced, not waited for.
    act(() => clearProtectedRichContent("gateway-replaced"));
    act(() => clearProtectedRichContent("gateway-replaced"));
    expect(probes()).toHaveLength(1);
  });

  test("asks nothing without an origin", () => {
    render(<Block origin={null} />);
    expect(shown()).toEqual(["checking"]);
    expect(probes()).toEqual([]);
  });
});

describe("useSessionNetworkBlock", () => {
  test("asks afresh for every session, and rows go by the latest answer", () => {
    render(<Block />);
    answer(VERDICT);
    const view = render(<Session generation="one" />);
    expect(shown()).toEqual(["enforced", "checking"]);
    answer(VERDICT);
    expect(shown()).toEqual(["enforced", "enforced"]);
    // The backend at this address was replaced by one without the block.
    view.rerender(<Session generation="two" />);
    expect(shown()).toEqual(["enforced", "checking"]);
    answer({ ...VERDICT, enforced: false });
    expect(shown()).toEqual(["not-enforced", "not-enforced"]);
    expect(probes()).toEqual([]);
  });

  test("silence is not enforcement, and a session that ended is not answered for", () => {
    jest.useFakeTimers();
    const view = render(<Session generation="one" />);
    act(() => {
      jest.advanceTimersByTime(NETWORK_PROBE_TIMEOUT_MS);
    });
    expect(shown()).toEqual(["not-enforced"]);
    view.rerender(<Session generation="two" />);
    expect(probes()).toHaveLength(1);
    view.unmount();
    expect(probes()).toEqual([]);
  });

  test("asks nothing before there is a session", () => {
    render(<Session generation={null} />);
    expect(shown()).toEqual(["checking"]);
    expect(probes()).toEqual([]);
  });
});
