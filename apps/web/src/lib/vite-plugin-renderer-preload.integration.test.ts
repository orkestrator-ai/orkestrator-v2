import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Manifest } from "vite";

test("the built startup document preloads the renderer's static closure after its CSP", async () => {
  const web = resolve(import.meta.dir, "../..");
  const out = await mkdtemp(join(tmpdir(), "ork-renderer-preload-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        join(web, "node_modules/vite/bin/vite.js"),
        "build",
        "--outDir",
        out,
        "--manifest",
        "--logLevel",
        "error",
      ],
      {
        cwd: web,
        env: { ...process.env, NODE_ENV: "production" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, [stdout, stderr].join("\n")).toBe(0);

    const [html, manifestJson] = await Promise.all([
      readFile(join(out, "index.html"), "utf8"),
      readFile(join(out, ".vite/manifest.json"), "utf8"),
    ]);
    const manifest = JSON.parse(manifestJson) as Manifest;
    const closure = new Set<string>();
    const visit = (key: string) => {
      const entry = manifest[key];
      if (!entry) throw new Error(`Production manifest has no entry for ${key}`);
      if (closure.has(entry.file)) return;
      closure.add(entry.file);
      for (const dependency of entry.imports ?? []) visit(dependency);
    };
    visit("src/renderer-entry.tsx");
    expect(closure.size).toBeGreaterThan(1);

    const page = new DOMParser().parseFromString(html, "text/html");
    const head = Array.from(page.head.children);
    const csp = head.findIndex(
      (element) => element.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy",
    );
    expect(csp).toBeGreaterThanOrEqual(0);
    const preloads = head.filter((element) => element.matches('link[rel="modulepreload"]'));
    const hrefs = preloads.map((link) => link.getAttribute("href"));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    for (const link of preloads) expect(head.indexOf(link)).toBeGreaterThan(csp);

    // The static startup frame ships in the built document (UI-performance 2002).
    expect(page.querySelector("#root [data-startup-frame]")?.textContent).toContain("Starting…");
    const scripts = Array.from(page.querySelectorAll("script"));
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(script.hasAttribute("src")).toBe(true);
      expect(script.textContent?.trim()).toBe("");
    }
    // Rolldown may share code by importing the same module already installed
    // by the startup script. The remaining chunks need their own preload.
    const startupScript = `./${manifest["index.html"]?.file}`;
    expect(
      head.findIndex(
        (element) =>
          element.matches('script[type="module"]') && element.getAttribute("src") === startupScript,
      ),
    ).toBeGreaterThan(csp);
    for (const file of closure) {
      const href = `./${file}`;
      if (href !== startupScript) expect(hrefs).toContain(href);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 70_000);
