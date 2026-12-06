import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  WEB_ANNOTATION_COMPONENT_LIMITS,
  WEB_ANNOTATION_CONFLICT,
  type WebAnnotation,
  type WebAnnotationComponent,
  type WebAnnotationPageIdentity,
} from "@orkestrator/protocol/web-annotations";
import {
  fixtureDestination,
  fixturePage,
} from "@orkestrator/protocol/testing/web-annotations-fixtures";
import { NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@/lib/native/events";
import { resetWebAnnotationAssetsForTests } from "@/lib/web-annotations/assets";
import { resetComponentGroupReadsForTests } from "@/lib/web-annotations/component-groups";
import { resetWebAnnotationSyncForTests } from "@/lib/web-annotations/sync";
import {
  createFakeCaptureApi,
  FakeWebAnnotationBackend,
  fixtureCapabilities,
  installFakeOrkestrator,
  invokeMock,
} from "@/test/web-annotation-fakes";
import {
  AnnotationHarness,
  panelState,
  seedBrowserLayout,
  useAnnotationUiTestBudget,
} from "@/test/web-annotation-harness";

let backend: FakeWebAnnotationBackend;
let bus: ReturnType<typeof installFakeOrkestrator>;

const BUTTON: WebAnnotationComponent = {
  key: "component-button",
  path: "src/components/Button.tsx",
  name: "Button",
  producer: "orkestrator-vite",
  line: 12,
};

function page(route: string): WebAnnotationPageIdentity {
  return { ...fixturePage, route, displayUrl: `http://localhost:5173${route}`, title: route };
}

function note(id: string, route: string, overrides: Partial<WebAnnotation> = {}) {
  return backend.seed({
    id,
    title: id,
    page: page(route),
    component: BUTTON,
    ...overrides,
  });
}

async function componentsScope() {
  const select = await screen.findByRole("combobox", { name: "Pages" });
  fireEvent.change(select, { target: { value: "component" } });
}

async function openGroup(name = "Button") {
  fireEvent.click(
    await screen.findByRole("button", { name: new RegExp(`Open component ${name}`) }),
  );
  return screen.findByRole("list", { name: "Notes on this component" });
}

async function composer() {
  const tray = await screen.findByRole("region", { name: "Batch review" });
  fireEvent.click(within(tray).getByRole("button", { name: "Request changes for selected…" }));
  const region = await screen.findByRole("region", { name: "Ask an agent" });
  fireEvent.click(await within(region).findByRole("radio", { name: /Claude Code/ }));
  return region;
}

function sharedOption(region: HTMLElement) {
  return region.querySelector<HTMLInputElement>("[data-shared-component-option] input")!;
}

describe("component groups (to-do 8339, retired)", () => {
  useAnnotationUiTestBudget();
  beforeEach(() => {
    resetWebAnnotationSyncForTests();
    resetWebAnnotationAssetsForTests();
    resetComponentGroupReadsForTests();
    window.localStorage.clear();
    bus = installFakeOrkestrator({ capture: createFakeCaptureApi().api });
    backend = new FakeWebAnnotationBackend("env-1").install();
    backend.capabilities = fixtureCapabilities({ componentGroups: true });
  });
  afterEach(() => {
    cleanup();
    resetWebAnnotationSyncForTests();
    resetComponentGroupReadsForTests();
    bus.restore();
    invokeMock.mockImplementation(() => Promise.resolve());
  });

  test("the Components scope lists qualifying groups only, and a group shows its notes", async () => {
    note("on-settings", "/settings");
    note("on-profile", "/profile", { lastActivityAt: "2026-09-21T13:00:00.000Z" });
    // One page only: no group, however many notes.
    note("lonely-a", "/billing", { component: { ...BUTTON, key: "component-card", name: "Card" } });
    note("lonely-b", "/billing", { component: { ...BUTTON, key: "component-card", name: "Card" } });
    // No qualifying hint: never grouped.
    backend.seed({ id: "plain", title: "plain", page: page("/team") });
    seedBrowserLayout({ open: true, filter: { scope: "all", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    await componentsScope();
    const groups = await screen.findByRole("list", { name: "Shared components" });
    expect(within(groups).getAllByRole("listitem")).toHaveLength(1);
    expect(within(groups).getByText("2 notes on 2 pages")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open component Card/ }) === null).toBe(true);
    const members = await openGroup();
    await waitFor(() => expect(within(members).getAllByRole("listitem")).toHaveLength(2));
    expect(within(members).getAllByText("line 12")).toHaveLength(2);
    expect(panelState()?.filter).toMatchObject({
      scope: "component",
      componentKey: BUTTON.key,
    });
    expect(screen.getByText(/A request takes 2 notes on 2 pages of 2 eligible pages/)).toBeTruthy();
  });

  test("the empty Components scope explains how a group forms", async () => {
    note("only-one", "/settings");
    seedBrowserLayout({ open: true, filter: { scope: "component", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    expect(
      (await screen.findByText(/A group forms when notes on two or more pages/)).closest(
        "[data-component-groups-empty]",
      ),
    ).toBeTruthy();
  });

  function seedPagedOverview() {
    note("chip-a", "/settings", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
    note("chip-b", "/profile", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
    for (let index = 0; index < WEB_ANNOTATION_COMPONENT_LIMITS.groupPageItems; index++) {
      const component = { ...BUTTON, key: `component-${index}`, name: `Widget ${index}` };
      const lastActivityAt = "2026-09-21T13:00:00.000Z";
      note(`w${index}a`, "/a", { component, lastActivityAt });
      note(`w${index}b`, "/b", { component, lastActivityAt });
    }
  }

  test("a chip opens a group that is absent from the first overview page", async () => {
    seedPagedOverview();
    seedBrowserLayout({ open: true, filter: { scope: "component", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    const groups = await screen.findByRole("list", { name: "Shared components" });
    expect(within(groups).getAllByRole("listitem")).toHaveLength(
      WEB_ANNOTATION_COMPONENT_LIMITS.groupPageItems,
    );
    expect(within(groups).queryByRole("button", { name: /Open component Button/ }) === null).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Next page of components" }));
    expect(await screen.findByRole("button", { name: /Open component Button/ })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Pages" }), { target: { value: "all" } });
    const chip = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`[data-component-chip="${BUTTON.key}"]`);
      expect(found).toBeTruthy();
      return found!;
    });
    expect(chip.getAttribute("aria-label")).toContain(
      "Shared component: Button, also noted on 1 other page",
    );
    expect(chip.textContent).toBe("Button · also on 1 other page");
    fireEvent.click(chip);
    await screen.findByRole("list", { name: "Notes on this component" });
    expect(panelState()?.filter).toMatchObject({ scope: "component", componentKey: BUTTON.key });
    // The detail is read by key, not found by paging the overview.
    const lookups = backend
      .callsOf("web_annotation_component_groups")
      .filter((call) => call.args.key === BUTTON.key && call.args.select === true);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((call) => call.args.cursor === undefined)).toBe(true);
  });

  test("selecting a group frames the request automatically; unticking sends it plainly", async () => {
    note("on-settings", "/settings");
    note("on-profile", "/profile");
    seedBrowserLayout({ open: true, filter: { scope: "component", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    await openGroup();
    fireEvent.click(await screen.findByRole("button", { name: "Select group" }));
    const tray = await screen.findByRole("region", { name: "Batch review" });
    const framing = tray.querySelector("[data-tray-component]")!;
    expect(framing.getAttribute("data-tray-component")).toBe("grouped");
    expect(framing.textContent).toContain("One shared component: Button · 2 notes on 2 of 2");
    const region = await composer();
    expect(sharedOption(region).checked).toBe(true);
    fireEvent.click(within(region).getByRole("button", { name: /Request changes from/ }));
    await waitFor(() => expect(backend.callsOf("web_annotation_request_prepare")).toHaveLength(1));
    expect(backend.callsOf("web_annotation_request_prepare")[0]!.args.sharedComponent).toEqual({
      source: "source-hint",
      key: BUTTON.key,
    });
    expect(
      (await within(region).findByText(/shared component/i, {
        selector: "[data-preparation-shared-component] *, [data-preparation-shared-component]",
      })) !== null,
    ).toBe(true);
    // Unticking removes the framing from the next preparation.
    fireEvent.click(sharedOption(region));
    expect(sharedOption(region).checked).toBe(false);
    fireEvent.click(within(region).getByRole("button", { name: /Request changes from/ }));
    await waitFor(() => expect(backend.callsOf("web_annotation_request_prepare")).toHaveLength(2));
    expect(backend.callsOf("web_annotation_request_prepare")[1]!.args.sharedComponent).toBe(
      undefined,
    );
  });

  test("an in-flight preview is discarded and excluding a note requires another preview", async () => {
    note("first", "/a");
    note("second", "/b");
    note("third", "/c");
    seedBrowserLayout({
      open: true,
      filter: { scope: "component", state: "open", componentKey: BUTTON.key },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    fireEvent.click(await screen.findByRole("button", { name: "Select group" }));
    const region = await composer();
    const prepare = within(region).getByRole("button", { name: /Request changes from/ });
    const gate = backend.hold("web_annotation_request_prepare");
    const send = () => within(region).queryByRole("button", { name: /^Send$/ });
    try {
      fireEvent.click(prepare);
      await within(region).findByText("Preparing preview…");
      fireEvent.click(sharedOption(region));
    } finally {
      await act(async () => gate.release());
    }
    expect(send()).toBeNull();
    fireEvent.click(prepare);
    await within(region).findByRole("button", { name: /^Send$/ });
    const tray = screen.getByRole("region", { name: "Batch review" });
    fireEvent.click(within(tray).getByRole("checkbox", { name: /Include “third”/ }));
    expect(send()).toBeNull();
    const thirdRow = screen.getByRole("button", { name: "Open note: third" });
    expect(within(thirdRow).getByText("Page outside this request")).toBeTruthy();
    expect(screen.getByText(/A request takes 2 notes on 2 pages of 3/)).toBeTruthy();
    fireEvent.click(prepare);
    fireEvent.click(await within(region).findByRole("button", { name: /^Send$/ }));
    expect(backend.callsOf("web_annotation_request_prepare").at(-1)?.args.annotations).toEqual([
      expect.objectContaining({ annotationId: "first" }),
      expect.objectContaining({ annotationId: "second" }),
    ]);
    expect(backend.callsOf("web_annotation_request_send")).toHaveLength(1);
  });

  test("replacing a group restores exclusions, and deselecting all notes clears its origin", async () => {
    note("first", "/a");
    note("second", "/b");
    backend.seed({ title: "Plain one" });
    backend.seed({ title: "Plain two" });
    seedBrowserLayout({
      open: true,
      filter: { scope: "component", state: "open", componentKey: BUTTON.key },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    fireEvent.click(await screen.findByRole("button", { name: "Select group" }));
    const include = screen.getByRole("checkbox", { name: /Include “first”/ }) as HTMLInputElement;
    fireEvent.click(include);
    expect(include.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Replace selection with group" }));
    expect(include.checked).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: "Pages" }), { target: { value: "all" } });
    for (const title of ["first", "second", "Plain one", "Plain two"]) {
      fireEvent.click(
        await screen.findByRole("checkbox", { name: new RegExp(`Select note.+${title}`) }),
      );
    }
    expect(
      screen
        .getByRole("region", { name: "Batch review" })
        .querySelector("[data-tray-component]") === null,
    ).toBe(true);
  });

  test("destination and import filters apply in both Components views", async () => {
    const alternative = { ...fixtureDestination, tabId: "tab-other", label: "Other session" };
    backend.destinations.push({
      ...backend.destinations[0]!,
      destination: alternative,
      title: "Other session",
    });
    for (const [id, route] of [
      ["a", "/a"],
      ["b", "/b"],
      ["c", "/c"],
      ["d", "/d"],
    ] as const) {
      note(id, route, { defaultDestination: id < "c" ? alternative : fixtureDestination });
    }
    note("hidden", "/hidden", { defaultDestination: alternative, hidden: true });
    note("unavailable", "/unavailable", { defaultDestination: alternative });
    backend.unavailableAnnotations.add("unavailable");
    seedBrowserLayout({ open: true, filter: { scope: "component", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    await screen.findByRole("option", { name: "Other session" });
    const destination = screen.getByRole("combobox", { name: "Destination" });
    fireEvent.change(destination, { target: { value: alternative.tabId } });
    await screen.findByRole("button", { name: /Open component Button: 3 notes on 3 pages/ });
    const list = await openGroup();
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));
    expect(within(list).queryByRole("button", { name: "Open note: hidden" }) === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Select group" }));
    expect(screen.queryByRole("checkbox", { name: /Include “unavailable”/ }) === null).toBe(true);
    fireEvent.change(destination, { target: { value: fixtureDestination.tabId } });
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Notes on this component" })).getAllByRole(
          "listitem",
        ),
      ).toHaveLength(2),
    );
    expect(panelState()?.filter?.componentKey).toBe(BUTTON.key);
    fireEvent.click(screen.getByRole("checkbox", { name: "Imported browser notes" }));
    await screen.findByText(/no longer available under these filters/);
  });

  test("a group read recovers on same-revision reconnect", async () => {
    note("first", "/a");
    note("second", "/b");
    backend.fail("web_annotation_component_groups", new Error("Network offline"));
    seedBrowserLayout({ open: true, filter: { scope: "component", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    await screen.findByText(/Network offline/i);
    act(() => bus.emit(NATIVE_EVENT_STREAM_CONNECTED_EVENT, {}));
    await screen.findByRole("button", { name: /Open component Button/ });
    expect(backend.revision).toBe(1);
  });

  test("component chips also recover on reconnect without a new revision", async () => {
    note("first", "/a");
    note("second", "/b");
    backend.fail("web_annotation_component_groups", new Error("Network offline"), { times: 2 });
    seedBrowserLayout({
      open: true,
      selectedAnnotationId: "first",
      filter: { scope: "all", state: "open" },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    await waitFor(() =>
      expect(backend.callsOf("web_annotation_component_groups").length).toBeGreaterThan(0),
    );
    expect(screen.queryByRole("button", { name: /Shared component: Button/ }) === null).toBe(true);
    backend.failures.delete("web_annotation_component_groups");
    act(() => bus.emit(NATIVE_EVENT_STREAM_CONNECTED_EVENT, {}));
    expect(await screen.findByRole("button", { name: /also noted on 1 other page/ })).toBeTruthy();
    expect(backend.revision).toBe(1);
  });

  test("overview paging keeps a network failure in place and restarts for an invalid cursor", async () => {
    seedPagedOverview();
    seedBrowserLayout({ open: true, filter: { scope: "component", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    const next = await screen.findByRole("button", { name: "Next page of components" });
    await screen.findByRole("list", { name: "Shared components" });
    backend.fail("web_annotation_component_groups", new Error("Network offline"));
    fireEvent.click(next);
    await screen.findByText(/Network offline/i);
    expect(screen.getByText("Page 2")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Previous page of components" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    backend.fail("web_annotation_component_groups", new Error("Component group cursor is invalid"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("list", { name: "Shared components" });
    expect(
      (screen.getByRole("button", { name: "Previous page of components" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("a large group selects distinct pages first and its member pager recovers from a conflict", async () => {
    for (let index = 0; index < 21; index++) {
      note(`page-${index}`, `/page-${index}`, {
        lastActivityAt: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
      });
    }
    note("newest-duplicate", "/page-20", { lastActivityAt: "2026-03-01T00:00:00.000Z" });
    seedBrowserLayout({
      open: true,
      filter: { scope: "component", state: "open", componentKey: BUTTON.key },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    await screen.findByText("1–20 of 22 notes");
    fireEvent.click(screen.getByRole("button", { name: "Select group" }));
    expect(
      screen.getByText(/A request takes 20 notes on 20 pages of 21 eligible pages/),
    ).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /Include “newest-duplicate”/ })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Include “page-20”/ }) === null).toBe(true);
    backend.fail("web_annotations_list", new Error("Network offline"));
    fireEvent.click(screen.getByRole("button", { name: "Next page of component notes" }));
    await screen.findByText("Network offline");
    expect(screen.getByText("Page 2")).toBeTruthy();
    backend.fail(
      "web_annotations_list",
      new Error(`${WEB_ANNOTATION_CONFLICT} the list changed during pagination`),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("1–20 of 22 notes");
  });

  test("a group fills remaining slots with recent notes after picking every page", async () => {
    for (let index = 0; index < 21; index++) {
      note(`recent-${index}`, "/a", {
        lastActivityAt: new Date(Date.UTC(2026, 2, index + 1)).toISOString(),
      });
    }
    note("only-on-b", "/b", { lastActivityAt: "2026-01-01T00:00:00Z" });
    note("only-on-c", "/c", { lastActivityAt: "2026-01-01T00:00:00Z" });
    seedBrowserLayout({
      open: true,
      filter: { scope: "component", state: "open", componentKey: BUTTON.key },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    fireEvent.click(await screen.findByRole("button", { name: "Select group" }));
    const tray = screen.getByRole("region", { name: "Batch review" });
    expect(within(tray).getAllByRole("checkbox")).toHaveLength(20);
    expect(within(tray).getByRole("checkbox", { name: /Include “only-on-b”/ })).toBeTruthy();
    expect(within(tray).getByRole("checkbox", { name: /Include “only-on-c”/ })).toBeTruthy();
    expect(within(tray).getByRole("checkbox", { name: /Include “recent-20”/ })).toBeTruthy();
    expect(within(tray).queryByRole("checkbox", { name: /Include “recent-0”/ }) === null).toBe(
      true,
    );
  });

  test("replacing a selection with a group drops unrelated notes; adding one back is the user's framing", async () => {
    note("on-settings", "/settings");
    note("on-profile", "/profile");
    backend.seed({ id: "unrelated", title: "Unrelated", page: page("/team") });
    seedBrowserLayout({ open: true, filter: { scope: "all", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Select note \d+: Unrelated/ }));
    await componentsScope();
    await openGroup();
    fireEvent.click(await screen.findByRole("button", { name: "Replace selection with group" }));
    const tray = await screen.findByRole("region", { name: "Batch review" });
    await waitFor(() =>
      expect(within(tray).queryByRole("checkbox", { name: /Include “Unrelated”/ }) === null).toBe(
        true,
      ),
    );
    expect(within(tray).getAllByRole("checkbox", { name: /Include “on-/ })).toHaveLength(2);
    // Back to the list: adding the unrelated note breaks the automatic framing.
    fireEvent.change(screen.getByRole("combobox", { name: "Pages" }), {
      target: { value: "all" },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: /Select note \d+: Unrelated/ }));
    await waitFor(() =>
      expect(tray.querySelector("[data-tray-component]")?.getAttribute("data-tray-component")).toBe(
        "mixed",
      ),
    );
    const region = await composer();
    expect(sharedOption(region).checked).toBe(false);
    fireEvent.click(sharedOption(region));
    fireEvent.click(within(region).getByRole("button", { name: /Request changes from/ }));
    await waitFor(() => expect(backend.callsOf("web_annotation_request_prepare")).toHaveLength(1));
    expect(backend.callsOf("web_annotation_request_prepare")[0]!.args.sharedComponent).toEqual({
      source: "user",
    });
  });

  test("Include archived shows archived members but only live notes can be selected", async () => {
    const archivedAt = "2026-09-21T12:30:00.000Z";
    note("live", "/settings");
    note("old", "/profile", { archivedAt });
    note("older", "/billing", { archivedAt });
    seedBrowserLayout({
      open: true,
      filter: {
        scope: "component",
        state: "open",
        includeArchived: true,
        componentKey: BUTTON.key,
      },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const members = await screen.findByRole("list", { name: "Notes on this component" });
    await waitFor(() => expect(within(members).getAllByRole("listitem")).toHaveLength(3));
    expect(within(members).getAllByText("Archived")).toHaveLength(2);
    expect(
      (await screen.findByText(/A request takes 1 note on 1 page of 1 eligible page/)) !== null,
    ).toBe(true);
    // Pages the request leaves out are marked.
    expect(members.querySelectorAll("[data-outside-request]")).toHaveLength(2);
  });

  test("a group whose notes are all archived cannot be selected", async () => {
    const archivedAt = "2026-09-21T12:30:00.000Z";
    note("old", "/settings", { archivedAt });
    note("older", "/profile", { archivedAt });
    seedBrowserLayout({
      open: true,
      filter: {
        scope: "component",
        state: "open",
        includeArchived: true,
        componentKey: BUTTON.key,
      },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const button = await screen.findByRole("button", { name: "Select group" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/No note in this group can be sent/)).toBeTruthy();
  });

  test("a group that stopped qualifying says so instead of listing stale notes", async () => {
    note("only", "/settings");
    seedBrowserLayout({
      open: true,
      filter: { scope: "component", state: "open", componentKey: BUTTON.key },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    expect(
      (await screen.findByText(/no longer available under these filters/)).closest(
        "[data-component-unavailable]",
      ),
    ).toBeTruthy();
  });

  test("an older backend hides Components and a stored Components scope shows This page", async () => {
    backend.capabilities = fixtureCapabilities();
    note("on-settings", "/settings?tab=profile");
    note("on-profile", "/profile");
    seedBrowserLayout({
      open: true,
      filter: { scope: "component", state: "open", componentKey: BUTTON.key },
    });
    renderInAppCommandScope(<AnnotationHarness />);
    const select = (await screen.findByRole("combobox", { name: "Pages" })) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("page"));
    expect(within(select).queryByRole("option", { name: "Components" }) === null).toBe(true);
    expect(document.querySelector("[data-component-chip]") === null).toBe(true);
    expect(backend.callsOf("web_annotation_component_groups")).toHaveLength(0);
  });
});
