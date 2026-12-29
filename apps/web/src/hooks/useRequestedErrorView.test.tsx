import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { errorViewStore, requestErrorView } from "@/lib/native-interaction-navigation";
import { appCommandScope } from "@/lib/node-scope-slots";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useRequestedErrorView } from "./useRequestedErrorView";

const showLatest = mock((_tabId: string) => undefined);

function Transcript({ tabId, ready }: { tabId: string; ready: boolean }) {
  useRequestedErrorView({
    environmentId: "env",
    tabId,
    ready,
    showLatest: () => showLatest(tabId),
  });
  return null;
}

const frame = () =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
const target = () => appCommandStore(errorViewStore).getState().target;

afterEach(() => {
  cleanup();
  showLatest.mockClear();
  appCommandStore(errorViewStore).setState({ target: null });
});

test("the failed tab shows its latest message once its transcript is on show, and only once", async () => {
  const { rerender } = renderInAppCommandScope(<Transcript tabId="failed" ready={false} />);
  act(() => requestErrorView(appCommandScope(), { environmentId: "env", tabId: "failed" }));
  await frame();
  expect(showLatest).not.toHaveBeenCalled();
  rerender(<Transcript tabId="failed" ready />);
  await frame();
  expect(showLatest.mock.calls).toEqual([["failed"]]);
  expect(target()).toBeNull();
  rerender(<Transcript tabId="failed" ready={false} />);
  rerender(<Transcript tabId="failed" ready />);
  await frame();
  expect(showLatest).toHaveBeenCalledTimes(1);
});

test("another tab is left where it is, and a request that waited too long is dropped", async () => {
  renderInAppCommandScope(<Transcript tabId="other" ready />);
  act(() => requestErrorView(appCommandScope(), { environmentId: "env", tabId: "failed" }));
  await frame();
  expect(target()).not.toBeNull();
  act(() =>
    appCommandStore(errorViewStore).setState({
      target: { environmentId: "env", tabId: "other", expiresAt: 0 },
    }),
  );
  await frame();
  expect(target()).toBeNull();
  expect(showLatest).not.toHaveBeenCalled();
});
