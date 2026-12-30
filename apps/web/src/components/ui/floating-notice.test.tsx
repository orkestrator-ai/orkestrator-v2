import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { memo, useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  FloatingNotice,
  FloatingNoticeAnchor,
  FloatingNoticeLayer,
  FloatingNoticeSlot,
  TRANSCRIPT_COLUMN_REM,
  floatingNoticeLayout,
  shiftedColumnLayout,
  useClaimFloatingNoticeColumnShift,
  useFloatingNoticeColumnShift,
  useInFloatingNoticeLayer,
} from "./floating-notice";

describe("floatingNoticeLayout", () => {
  test("puts the card beside a centred column when the pane leaves room", () => {
    // 95rem pane: 56rem column, 19.5rem a side.
    expect(floatingNoticeLayout(95, TRANSCRIPT_COLUMN_REM)).toEqual({
      placement: "beside",
      cardRem: 18,
    });
    // Narrower gutters shrink the card down to its minimum.
    expect(floatingNoticeLayout(87, TRANSCRIPT_COLUMN_REM)).toEqual({
      placement: "beside",
      cardRem: 14,
    });
  });

  test("folds into a pill when the card would cover the column", () => {
    expect(floatingNoticeLayout(86, TRANSCRIPT_COLUMN_REM)).toEqual({
      placement: "pill",
      cardRem: 18,
    });
    // A phone-width pane opens a card no wider than the pane.
    expect(floatingNoticeLayout(16, TRANSCRIPT_COLUMN_REM)).toEqual({
      placement: "pill",
      cardRem: 14.5,
    });
  });

  test("a pane without a column shows the card over its content until it is narrow", () => {
    expect(floatingNoticeLayout(60)).toEqual({ placement: "over", cardRem: 18 });
    expect(floatingNoticeLayout(30)).toEqual({ placement: "pill", cardRem: 18 });
  });

  test("shows the card before the pane is measured", () => {
    expect(floatingNoticeLayout(0, TRANSCRIPT_COLUMN_REM)).toEqual({
      placement: "beside",
      cardRem: 18,
    });
    expect(floatingNoticeLayout(0)).toEqual({ placement: "over", cardRem: 18 });
  });
});

describe("shiftedColumnLayout", () => {
  test("moves the column left just far enough for a card beside it", () => {
    // 80rem pane: centred, 12rem a side is too little; moved 7.5rem left, the
    // right gutter takes a full card plus its edge and gap.
    expect(shiftedColumnLayout(80, TRANSCRIPT_COLUMN_REM)).toEqual({ cardRem: 18, shiftRem: 7.5 });
    // Nearer the centred breakpoint the column needs to move less.
    expect(shiftedColumnLayout(86, TRANSCRIPT_COLUMN_REM)).toEqual({ cardRem: 18, shiftRem: 4.5 });
    // At the narrowest, the minimum card leaves the column its 2rem left inset.
    expect(shiftedColumnLayout(73.5, TRANSCRIPT_COLUMN_REM)).toEqual({
      cardRem: 14,
      shiftRem: 6.75,
    });
  });

  test("is null when the centred column already leaves room, or no shift does", () => {
    expect(shiftedColumnLayout(87, TRANSCRIPT_COLUMN_REM)).toBeNull();
    expect(shiftedColumnLayout(73, TRANSCRIPT_COLUMN_REM)).toBeNull();
    expect(shiftedColumnLayout(0, TRANSCRIPT_COLUMN_REM)).toBeNull();
    expect(shiftedColumnLayout(80)).toBeNull();
  });
});

describe("FloatingNotice", () => {
  const realResizeObserver = globalThis.ResizeObserver;
  const realRect = HTMLElement.prototype.getBoundingClientRect;
  let paneWidth = 0;
  let paneHeight = 300;
  let resize: () => void;

  beforeEach(() => {
    cleanup();
    paneWidth = 0;
    paneHeight = 300;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        resize = () => this.callback([], this as unknown as ResizeObserver);
        this.callback([], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        width: paneWidth,
        height: paneHeight,
        top: 0,
        left: 0,
        right: paneWidth,
        bottom: this.hasAttribute("data-floating-notice-anchor") ? 0 : paneHeight,
      } as DOMRect;
    };
  });

  afterEach(() => {
    globalThis.ResizeObserver = realResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = realRect;
  });

  function notice(onDismiss = () => {}) {
    return (
      <FloatingNotice
        label="Agent mail"
        summary="2 messages in inbox · pull only"
        pill={2}
        onDismiss={onDismiss}
        dismissLabel="Dismiss agent mail notice"
        actions={<button type="button">Deliver now</button>}
      >
        <p>2 messages in inbox · pull only</p>
      </FloatingNotice>
    );
  }

  test("without a layer, renders a plain card in place", () => {
    const onDismiss = mock(() => {});
    render(notice(onDismiss));
    expect(screen.getByRole("region", { name: "Agent mail" })).toBeTruthy();
    expect(screen.getByText("2 messages in inbox · pull only")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Agent mail:/ }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Minimize Agent mail" }) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss agent mail notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  test("portals into the layer's anchor, and a nested layer joins the outer stack", () => {
    paneWidth = 1600;
    const { container } = render(
      <FloatingNoticeLayer columnRem={TRANSCRIPT_COLUMN_REM}>
        <div data-testid="content">
          <FloatingNoticeLayer columnRem={TRANSCRIPT_COLUMN_REM}>{notice()}</FloatingNoticeLayer>
        </div>
      </FloatingNoticeLayer>,
    );
    const anchors = container.querySelectorAll("[data-floating-notice-anchor]");
    expect(anchors).toHaveLength(1);
    const card = screen.getByRole("region", { name: "Agent mail" });
    expect(anchors[0]!.contains(card)).toBe(true);
    expect(screen.getByTestId("content").contains(card)).toBe(false);
  });

  test("a layer can show its notices at an anchor further down", () => {
    paneWidth = 1600;
    render(
      <FloatingNoticeLayer anchor={false}>
        {notice()}
        <div data-testid="region">
          <FloatingNoticeAnchor columnRem={TRANSCRIPT_COLUMN_REM} />
        </div>
      </FloatingNoticeLayer>,
    );
    expect(
      screen.getByTestId("region").contains(screen.getByRole("region", { name: "Agent mail" })),
    ).toBe(true);
  });

  test("beside a column, the card has no minimize control", () => {
    paneWidth = 1600;
    render(<FloatingNoticeLayer columnRem={TRANSCRIPT_COLUMN_REM}>{notice()}</FloatingNoticeLayer>);
    expect(screen.getByRole("region", { name: "Agent mail" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Minimize Agent mail" }) === null).toBe(true);
  });

  test("a narrow pane shows a labelled pill that opens and closes the card", () => {
    paneWidth = 800;
    render(
      <div>
        <FloatingNoticeLayer columnRem={TRANSCRIPT_COLUMN_REM}>{notice()}</FloatingNoticeLayer>
        <button type="button">Outside</button>
      </div>,
    );
    const pill = () =>
      screen.getByRole("button", { name: "Agent mail: 2 messages in inbox · pull only" });
    expect(pill().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);

    fireEvent.click(pill());
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Agent mail" }));

    // Escape from inside the card closes it and returns focus to the pill.
    const deliver = screen.getByRole("button", { name: "Deliver now" });
    deliver.focus();
    fireEvent.keyDown(deliver, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);
    expect(document.activeElement).toBe(pill());

    fireEvent.click(pill());
    act(() => {
      fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    });
    expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);
  });

  test("a notice that cannot wait opens in a narrow pane, and again for the next thing", () => {
    paneWidth = 600;
    const notice = (openFor?: string) => (
      <FloatingNoticeLayer columnRem={TRANSCRIPT_COLUMN_REM}>
        <FloatingNotice label="Waiting" summary="Approve it" openFor={openFor}>
          Approve it
        </FloatingNotice>
      </FloatingNoticeLayer>
    );
    const { rerender } = render(notice("first"));
    const open = () => screen.queryByRole("region", { name: "Waiting" }) !== null;
    expect(open()).toBe(true);
    // Not a dialog: it takes no focus from the composer.
    expect(document.activeElement === document.body).toBe(true);
    fireEvent.pointerDown(document.body);
    expect(open()).toBe(false);
    rerender(notice("first"));
    expect(open()).toBe(false);
    rerender(notice("second"));
    expect(open()).toBe(true);
    rerender(notice());
    expect(open()).toBe(false);
  });

  test("over a pane's content, the card can be minimized to a pill and reopened", () => {
    paneWidth = 900;
    render(<FloatingNoticeLayer>{notice()}</FloatingNoticeLayer>);
    fireEvent.click(screen.getByRole("button", { name: "Minimize Agent mail" }));
    expect(screen.queryByRole("region", { name: "Agent mail" }) === null).toBe(true);
    const pill = screen.getByRole("button", {
      name: "Agent mail: 2 messages in inbox · pull only",
    });
    expect(document.activeElement).toBe(pill);
    fireEvent.click(pill);
    expect(screen.getByRole("region", { name: "Agent mail" })).toBeTruthy();
  });

  test("stacks errors above warnings above information", () => {
    paneWidth = 900;
    render(
      <FloatingNoticeLayer>
        <FloatingNotice tone="info" label="Info" summary="info" />
        <FloatingNotice tone="error" label="Error" summary="error" />
        <FloatingNotice tone="warning" label="Warning" summary="warning" />
      </FloatingNoticeLayer>,
    );
    const order = (name: string) =>
      Number((screen.getByRole("region", { name }).parentElement as HTMLElement).style.order);
    expect(order("Error")).toBeLessThan(order("Warning"));
    expect(order("Warning")).toBeLessThan(order("Info"));
  });
  test("bounds the stack to pane height and updates on height-only resize", () => {
    paneWidth = 1600;
    const { container } = render(<FloatingNoticeLayer>{notice()}</FloatingNoticeLayer>);
    const stack = container.querySelector<HTMLElement>("[data-floating-notice-stack]")!;
    expect(stack.style.maxHeight).toBe("288px");
    act(() => {
      paneHeight = 160;
      resize();
    });
    expect(stack.style.maxHeight).toBe("148px");
    expect(stack.style.getPropertyValue("--floating-notice-height")).toBe("148px");
  });

  test("an independent conversation layer keeps its notices in its pane", () => {
    paneWidth = 800;
    render(
      <FloatingNoticeLayer>
        <FloatingNotice label="Panel" summary="panel" />
        <section data-testid="conversation">
          <FloatingNoticeLayer independent columnRem={56}>
            {notice()}
          </FloatingNoticeLayer>
        </section>
      </FloatingNoticeLayer>,
    );
    expect(
      screen
        .getByTestId("conversation")
        .contains(screen.getByRole("button", { name: /^Agent mail:/ })),
    ).toBe(true);
    expect(
      screen
        .getByTestId("conversation")
        .contains(screen.getByRole("button", { name: "Minimize Panel" })),
    ).toBe(false);
  });

  describe("an independent layer hosting the outer layer's notices", () => {
    const panel = (hosting: "first" | "second" | null) => (
      <FloatingNoticeLayer anchor={false}>
        <FloatingNotice label="Panel" summary="panel" tone="warning" />
        <section data-testid="area">
          <FloatingNoticeAnchor />
          {(["first", "second"] as const).map((id) => (
            <section key={id} data-testid={id}>
              <FloatingNoticeLayer
                independent
                hostsOuterNotices={hosting === id}
                columnRem={TRANSCRIPT_COLUMN_REM}
              >
                {id === "first" ? notice() : null}
              </FloatingNoticeLayer>
            </section>
          ))}
        </section>
      </FloatingNoticeLayer>
    );
    const stackOf = (element: HTMLElement) => element.closest("[data-floating-notice-stack]");

    test("stacks both in one column, beside the transcript", () => {
      paneWidth = 1600;
      render(panel("first"));
      const outer = screen.getByRole("region", { name: "Panel" });
      const own = screen.getByRole("region", { name: "Agent mail" });
      expect(stackOf(outer) === stackOf(own)).toBe(true);
      expect(screen.getByTestId("first").contains(outer)).toBe(true);
      expect(outer.style.width).toBe(own.style.width);
      expect(screen.queryByRole("button", { name: "Minimize Panel" }) === null).toBe(true);
    });

    test("keeps the outer notice open over a pane with no room beside its column", () => {
      paneWidth = 800;
      render(panel("first"));
      const outer = screen.getByRole("region", { name: "Panel" });
      const pill = screen.getByRole("button", { name: /^Agent mail:/ });
      expect(stackOf(outer) === stackOf(pill)).toBe(true);
      expect(screen.getByRole("button", { name: "Minimize Panel" })).toBeTruthy();
    });

    test("folds the outer notice into a pill in a pane too narrow for a card", () => {
      paneWidth = 200;
      render(panel("first"));
      expect(screen.getByRole("button", { name: "Panel: panel" })).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Panel" }) === null).toBe(true);
    });

    test("follows the hosting pane, and returns to its own anchor without one", () => {
      paneWidth = 1600;
      const { rerender } = render(panel("first"));
      const holds = (id: string) =>
        screen.getByTestId(id).contains(screen.getByRole("region", { name: "Panel" }));
      expect(holds("first")).toBe(true);
      rerender(panel("second"));
      expect(holds("second")).toBe(true);
      rerender(panel(null));
      expect([holds("area"), holds("first"), holds("second")]).toEqual([true, false, false]);
      rerender(panel("first"));
      expect(holds("first")).toBe(true);
    });

    const alerting = (hosting: "first" | "second", summary: string) => (
      <FloatingNoticeLayer anchor={false}>
        <FloatingNotice label="Panel" summary={summary} role="alert" tone="error">
          {summary}
        </FloatingNotice>
        <FloatingNoticeAnchor />
        {(["first", "second"] as const).map((id) => (
          <section key={id} data-testid={id}>
            <FloatingNoticeLayer
              independent
              hostsOuterNotices={hosting === id}
              columnRem={TRANSCRIPT_COLUMN_REM}
            />
          </section>
        ))}
      </FloatingNoticeLayer>
    );

    test("announces an open notice in its first host, not in the next until it changes", () => {
      paneWidth = 1600;
      const { rerender } = render(alerting("first", "one"));
      expect(screen.getByRole("alert", { name: "Panel" }).textContent).toContain("one");
      rerender(alerting("second", "one"));
      expect(screen.queryByRole("alert") === null).toBe(true);
      const moved = screen.getByRole("region", { name: "Panel" });
      expect(screen.getByTestId("second").contains(moved)).toBe(true);
      expect(moved.getAttribute("aria-live")).toBe("off");
      rerender(alerting("second", "two"));
      const changed = screen.getByRole("alert", { name: "Panel" });
      expect(changed.textContent).toContain("two");
      expect(changed.hasAttribute("aria-live")).toBe(false);
    });

    test("a moved pill keeps an empty live region until its summary changes", () => {
      paneWidth = 200;
      const { rerender } = render(alerting("first", "one"));
      const live = () => screen.getByRole("alert", { name: "Notice announcement" });
      expect(live().textContent).toBe("Panel: one");
      rerender(alerting("second", "one"));
      expect(screen.getByTestId("second").contains(live())).toBe(true);
      expect(live().textContent).toBe("");
      expect(screen.getByRole("button", { name: "Panel: one" })).toBeTruthy();
      const moved = live();
      rerender(alerting("second", "two"));
      expect(live() === moved).toBe(true);
      expect(moved.textContent).toBe("Panel: two");
    });

    describe("with a FloatingNoticeSlot", () => {
      type SlotLayout = Parameters<Parameters<typeof FloatingNoticeSlot>[0]["children"]>[0];
      let layout: SlotLayout | undefined;
      function SlotCard({ value }: { value: SlotLayout }) {
        layout = value;
        const shift = value.placement === "beside" ? null : value.columnShift;
        useClaimFloatingNoticeColumnShift(shift !== null);
        return (
          <div data-testid="slot" style={{ width: `${shift?.cardRem ?? value.cardRem}rem` }} />
        );
      }
      function Column() {
        return <div data-testid="column" data-shift={useFloatingNoticeColumnShift()} />;
      }
      const slotted = (hosted: boolean) => (
        <FloatingNoticeLayer anchor={false}>
          <FloatingNoticeSlot>{(value) => <SlotCard value={value} />}</FloatingNoticeSlot>
          <FloatingNotice label="Panel" summary="panel" />
          <section data-testid="area">
            <FloatingNoticeAnchor />
            <section data-testid="pane">
              <FloatingNoticeLayer
                independent
                hostsOuterNotices={hosted}
                columnRem={TRANSCRIPT_COLUMN_REM}
              >
                <Column />
              </FloatingNoticeLayer>
            </section>
          </section>
        </FloatingNoticeLayer>
      );

      test("puts the slot in the host's stack at the host's width", () => {
        paneWidth = 1424; // 89rem: a 15rem card fits beside the column.
        const { rerender } = render(slotted(true));
        const slot = screen.getByTestId("slot");
        const card = screen.getByRole("region", { name: "Panel" });
        expect(stackOf(slot) === stackOf(card)).toBe(true);
        expect(screen.getByTestId("pane").contains(slot)).toBe(true);
        expect(layout).toMatchObject({ placement: "beside", cardRem: 15, columnShift: null });
        expect(layout?.heightPx).toBe(288);
        expect(slot.style.width).toBe(card.style.width);

        rerender(slotted(false));
        expect(screen.getByTestId("pane").contains(screen.getByTestId("slot"))).toBe(false);
        expect(screen.getByTestId("area").contains(screen.getByTestId("slot"))).toBe(true);
        expect(layout).toMatchObject({ placement: "over", cardRem: 18, columnShift: null });
      });

      test("a claimed shift moves the host's column, and is released with the host", () => {
        paneWidth = 1280; // 80rem: a card fits only once the column moves 7.5rem.
        const { rerender } = render(slotted(true));
        const shift = () => screen.getByTestId("column").getAttribute("data-shift");
        expect(layout?.columnShift).toEqual({ cardRem: 18, shiftRem: 7.5 });
        expect(shift()).toBe("7.5");
        rerender(slotted(false));
        expect(layout?.columnShift).toBeNull();
        expect(shift()).toBe("0");
      });
    });
  });

  test.each(["status", "alert"] as const)(
    "announces inserted and updated collapsed %s summaries",
    (role) => {
      paneWidth = 128;
      const tree = (summary?: string) => (
        <FloatingNoticeLayer columnRem={56}>
          {summary && <FloatingNotice role={role} label="Attention" summary={summary} />}
        </FloatingNoticeLayer>
      );
      const { rerender } = render(tree());
      rerender(tree("First notice"));
      const live = screen.getByRole(role, { name: "Notice announcement" });
      expect(live.textContent).toBe("Attention: First notice");
      expect(live.getAttribute("aria-live")).toBe(role === "alert" ? "assertive" : "polite");
      rerender(tree("Changed notice"));
      expect(screen.getByRole(role, { name: "Notice announcement" })).toBe(live);
      expect(live.textContent).toBe("Attention: Changed notice");
      expect(
        screen
          .getByRole("button", { name: "Attention: Changed notice" })
          .getAttribute("aria-expanded"),
      ).toBe("false");
    },
  );

  test("a claimed column shift docks notices beside the moved column until released", () => {
    // 80rem: only a shifted column leaves room beside it.
    paneWidth = 1280;
    function Shift({ claim }: { claim: boolean }) {
      useClaimFloatingNoticeColumnShift(claim);
      return <span data-testid="shift">{useFloatingNoticeColumnShift()}</span>;
    }
    const tree = (claim: boolean) => (
      <FloatingNoticeLayer columnRem={TRANSCRIPT_COLUMN_REM}>
        <Shift claim={claim} />
        {notice()}
      </FloatingNoticeLayer>
    );
    const { rerender } = render(tree(false));
    expect(screen.getByTestId("shift").textContent).toBe("0");
    expect(screen.getByRole("button", { name: /^Agent mail:/ })).toBeTruthy();

    rerender(tree(true));
    expect(screen.getByTestId("shift").textContent).toBe("7.5");
    const card = screen.getByRole("region", { name: "Agent mail" });
    expect(card.style.width).toBe("18rem");
    expect(screen.queryByRole("button", { name: "Minimize Agent mail" }) === null).toBe(true);

    // A pane too narrow for any shift ignores the claim.
    act(() => {
      paneWidth = 1100;
      resize();
    });
    expect(screen.getByTestId("shift").textContent).toBe("0");
    act(() => {
      paneWidth = 1280;
      resize();
    });
    expect(screen.getByTestId("shift").textContent).toBe("7.5");

    rerender(tree(false));
    expect(screen.getByTestId("shift").textContent).toBe("0");
    expect(screen.getByRole("button", { name: /^Agent mail:/ })).toBeTruthy();
  });

  test("without a layer, a claim does nothing", () => {
    function Shift() {
      useClaimFloatingNoticeColumnShift(true);
      return <span data-testid="shift">{useFloatingNoticeColumnShift()}</span>;
    }
    render(<Shift />);
    expect(screen.getByTestId("shift").textContent).toBe("0");
  });

  test("layer presence consumers do not render on anchor geometry changes", () => {
    paneWidth = 1600;
    let renders = 0;
    const Controller = memo(function Controller() {
      const inside = useInFloatingNoticeLayer();
      useEffect(() => {
        renders += 1;
      });
      return <span>{String(inside)}</span>;
    });
    render(
      <FloatingNoticeLayer columnRem={56}>
        <Controller />
        {notice()}
      </FloatingNoticeLayer>,
    );
    const before = renders;
    act(() => {
      paneWidth = 800;
      resize();
    });
    expect(screen.getByRole("button", { name: /^Agent mail:/ })).toBeTruthy();
    expect(renders).toBe(before);
  });
});
