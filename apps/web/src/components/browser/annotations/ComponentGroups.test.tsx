import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  WebAnnotation,
  WebAnnotationComponent,
  WebAnnotationPageIdentity,
} from "@orkestrator/protocol/web-annotations";
import { fixturePage } from "@orkestrator/protocol/testing/web-annotations-fixtures";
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

  test("a chip opens its group even when the group is beyond the first overview page", async () => {
    note("chip-a", "/settings", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
    note("chip-b", "/profile", { lastActivityAt: "2026-01-01T00:00:00.000Z" });
    // 200 newer groups fill the first overview page.
    for (let index = 0; index < 200; index++) {
      const component = { ...BUTTON, key: `component-${index}`, name: `Widget ${index}` };
      const at = "2026-09-21T13:00:00.000Z";
      backend.seed({
        title: `w${index}a`,
        page: page("/a"),
        component,
        lastActivityAt: at,
        state: "resolved",
      });
      backend.seed({
        title: `w${index}b`,
        page: page("/b"),
        component,
        lastActivityAt: at,
        state: "resolved",
      });
    }
    seedBrowserLayout({ open: true, filter: { scope: "all", state: "open" } });
    renderInAppCommandScope(<AnnotationHarness />);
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
