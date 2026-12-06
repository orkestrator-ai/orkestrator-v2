import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { LazyLoadBoundary } from "./LazyLoadBoundary";
import { lazyWithPreload } from "./lazy-with-preload";

function Loaded() {
  return <p>loaded</p>;
}

function host(Component: React.ComponentType) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Component />
    </Suspense>
  );
}

afterEach(cleanup);

describe("lazyWithPreload", () => {
  test("without a preload, the first render suspends and then shows the component", async () => {
    const Component = lazyWithPreload(async () => Loaded);
    render(host(Component));
    expect(screen.getByText("loading")).toBeTruthy();
    expect(await screen.findByText("loaded")).toBeTruthy();
  });

  test("once preloaded, a first render does not suspend", async () => {
    const load = mock(async () => Loaded);
    const Component = lazyWithPreload(load);
    await Component.preload();
    render(host(Component));
    expect(screen.getByText("loaded")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("a failed load is not cached; the next preload tries again", async () => {
    let attempt = 0;
    const Component = lazyWithPreload(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("chunk failed");
      return Loaded;
    });
    await expect(Component.preload()).rejects.toThrow("chunk failed");
    await Component.preload();
    render(host(Component));
    expect(screen.getByText("loaded")).toBeTruthy();
    expect(attempt).toBe(2);
  });

  test("a render-started chunk failure recovers through Reload application", async () => {
    const load = mock(async () => Loaded);
    load.mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"));
    const Failed = lazyWithPreload(load);
    const reload = mock(() => {
      const Fresh = lazyWithPreload(load);
      view.rerender(
        <LazyLoadBoundary key="reloaded">
          <Fresh />
        </LazyLoadBoundary>,
      );
    });
    const view = render(
      <LazyLoadBoundary onReload={reload}>
        <Failed />
      </LazyLoadBoundary>,
    );

    const reloadButton = await screen.findByRole("button", { name: "Reload application" });
    expect(screen.queryAllByRole("button", { name: "Retry view" })).toHaveLength(0);
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(reloadButton);
    expect(await screen.findByText("loaded")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
