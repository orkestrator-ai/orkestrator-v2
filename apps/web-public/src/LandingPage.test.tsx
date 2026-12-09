import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { PRIMARY_DOWNLOADS, detectDownloadPlatform, downloadUrl } from "./downloads";
import { LandingPage } from "./LandingPage";
import { CONNECT_PATH, RELEASES_PATH, isConnectPath } from "./routes";

afterEach(() => {
  cleanup();
  spyOn(navigator.clipboard, "writeText").mockRestore();
});

describe("LandingPage", () => {
  const expectedCommand =
    "curl -fsSL https://orkestrator.dev/install.sh | bash -s -- --tailscale-serve --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev";

  test("displays and copies the published install arguments for both hosted origins", async () => {
    const writeText = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(<LandingPage />);

    expect(screen.getByText(expectedCommand).textContent).toBe(`$ ${expectedCommand}`);
    // Keep the landing command aligned with the published installation example.
    const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
    const publishedCommand = readme.match(
      /curl -fsSL https:\/\/orkestrator\.dev\/install\.sh[^`]+/,
    )?.[0];
    expect(publishedCommand?.replace(/\\\n\s*/g, "").trim()).toBe(expectedCommand);
    fireEvent.click(screen.getByRole("button", { name: "Copy install command" }));

    await screen.findByRole("button", { name: "Install command copied" });
    expect(writeText).toHaveBeenCalledWith(expectedCommand);
    await waitFor(
      () => expect(screen.getByRole("button", { name: "Copy install command" })).toBeTruthy(),
      { timeout: 3000 },
    );
  });

  test("keeps the command selectable and allows retry after clipboard refusal", async () => {
    const writeText = spyOn(navigator.clipboard, "writeText")
      .mockRejectedValueOnce(new DOMException("Clipboard denied", "NotAllowedError"))
      .mockResolvedValue(undefined);
    render(<LandingPage />);

    fireEvent.click(screen.getByRole("button", { name: "Copy install command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Install command copied" }) === null).toBe(true);
    expect(screen.getByText(expectedCommand)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy install command" }));
    await screen.findByRole("button", { name: "Install command copied" });
    expect(writeText).toHaveBeenCalledTimes(2);
  });

  test("makes download the primary action and keeps login as the secondary one", () => {
    render(<LandingPage />);

    const platform = detectDownloadPlatform(navigator);
    const download = platform ? PRIMARY_DOWNLOADS[platform] : null;
    const name = download ? `Download for ${download.label}` : "Download Orkestrator";
    const href = download ? downloadUrl(download) : "#download";
    const primaries = screen.getAllByRole("link", { name });
    expect(primaries).toHaveLength(2);
    for (const link of primaries) {
      expect(link.getAttribute("href")).toBe(href);
      expect(link.className).toContain("landing-button--primary");
    }

    const logins = screen.getAllByRole("link", { name: "Log in to your backend" });
    expect(logins).toHaveLength(2);
    for (const link of logins) {
      expect(link.getAttribute("href")).toBe(CONNECT_PATH);
      expect(link.className).toContain("landing-button--secondary");
    }
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("link", { name: "Log in" }).getAttribute("href")).toBe(
      CONNECT_PATH,
    );
    expect(within(header).getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
      "#download",
    );
  });

  test("lists every desktop build with a stable latest-release link", () => {
    render(<LandingPage />);

    const section = document.getElementById("download")!;
    const links = within(section)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"))
      .filter((href) => href?.includes("/releases/latest/download/"));
    expect(links).toEqual([
      "https://github.com/orkestrator-ai/orkestrator-v2/releases/latest/download/orkestrator-v2-mac-arm64.dmg",
      "https://github.com/orkestrator-ai/orkestrator-v2/releases/latest/download/orkestrator-v2-linux-x86_64.AppImage",
      "https://github.com/orkestrator-ai/orkestrator-v2/releases/latest/download/orkestrator-v2-linux-x64.pacman",
    ]);
  });

  test("switches the product tour between app screens", () => {
    render(<LandingPage />);

    const pipeline = screen.getByRole("tab", { name: "Build pipelines" });
    expect(pipeline.getAttribute("aria-selected")).toBe("true");
    expect(
      screen.getByRole("figure", { name: /build pipeline in the Orkestrator app/ }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Multi Review" }));
    expect(screen.getByRole("tab", { name: "Multi Review" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getByRole("figure", { name: /Multi Review run/ })).toBeTruthy();
    expect(
      screen.queryByRole("figure", { name: /build pipeline in the Orkestrator app/ }) === null,
    ).toBe(true);

    fireEvent.keyDown(screen.getByRole("tablist", { name: "Product tour" }), { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Coordinator" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      "tour-tab-coordinator",
    );
  });

  test("links the navigation and footer to the Releases page", () => {
    render(<LandingPage />);

    const sections = screen.getByRole("navigation", { name: "Sections" });
    const navLink = within(sections).getByRole("link", { name: "Releases" });
    expect(navLink.getAttribute("href")).toBe(RELEASES_PATH);
    expect(navLink.getAttribute("aria-current")).toBeNull();
    expect(within(sections).getByRole("link", { name: "Security" }).getAttribute("href")).toBe(
      "#security",
    );
    const footer = screen.getByRole("navigation", { name: "Footer" });
    expect(within(footer).getByRole("link", { name: "Releases" }).getAttribute("href")).toBe(
      RELEASES_PATH,
    );
  });

  test("explains what the app does and shows it", () => {
    render(<LandingPage />);

    expect(screen.getByRole("heading", { name: /One window for every agent/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Isolation is the default/ })).toBeTruthy();
    expect(screen.getByRole("figure", { name: /a Claude Code session/ })).toBeTruthy();
    for (const id of ["how-it-works", "tour", "security", "download"]) {
      expect(document.getElementById(id)).toBeTruthy();
    }
  });
});

describe("isConnectPath", () => {
  test("matches only the connect page", () => {
    expect(isConnectPath("/connect")).toBe(true);
    expect(isConnectPath("/connect/")).toBe(true);
    expect(isConnectPath("/")).toBe(false);
    expect(isConnectPath("/connections")).toBe(false);
  });
});
