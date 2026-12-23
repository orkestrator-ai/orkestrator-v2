import { describe, expect, test } from "bun:test";
import { createOrkestratorScriptPrompt } from "./orkestrator-script-prompt";

describe("createOrkestratorScriptPrompt", () => {
  test("includes local-environment guidance", () => {
    const prompt = createOrkestratorScriptPrompt(true);

    expect(prompt).toContain("Create or update a project root file named `orkestrator-ai.json`");
    expect(prompt).toContain(
      "This is a local environment, so include useful setup commands in `setupLocal`.",
    );
    expect(prompt).toContain("Prefer Bun over npm/yarn");
    expect(prompt).toContain("`run`: array of strings");
  });

  test("derives run commands from the repository's task runner rather than the example", () => {
    // This repository's own commands are mise tasks, so a prompt that hardcoded
    // `bun run dev` would rewrite `orkestrator-ai.json` into a Play/Run button
    // that resolves nothing.
    const prompt = createOrkestratorScriptPrompt(true);

    expect(prompt).toContain("mise.toml");
    expect(prompt).toContain("mise run <task>");
    expect(prompt).toContain("Do not copy the example above when the repository disagrees");
    expect(prompt).toContain("task runner");
  });

  test("has local setup give each worktree its own environment file and ports", () => {
    for (const local of [true, false]) {
      const prompt = createOrkestratorScriptPrompt(local);
      expect(prompt).toContain("`COMPOSE_PROJECT_NAME`");
      expect(prompt).toContain("`$ORKESTRATOR_PORT_BASE` through `$ORKESTRATOR_PORT_MAX`");
      expect(prompt).toContain("only if it does not exist yet (never overwrite one)");
    }
  });

  test("includes container-environment guidance", () => {
    const prompt = createOrkestratorScriptPrompt(false);

    expect(prompt).toContain(
      "This is a containerized environment, so include useful setup commands in `setupContainer`.",
    );
    expect(prompt).toContain("`setupContainer`");
    expect(prompt).toContain("`setupLocal`");
  });

  test("guides system packages into aptPackages rather than root steps (#2220)", () => {
    for (const local of [true, false]) {
      const prompt = createOrkestratorScriptPrompt(local);
      expect(prompt).toContain("`aptPackages`: array of Debian package names (optional)");
      expect(prompt).toContain(
        "Never use it to install Debian packages; use `aptPackages` instead",
      );
      expect(prompt).toContain("at most 32 names");
      expect(prompt).toContain("no versions (`name=1.2`)");
      expect(prompt).toContain("Move an existing `root` step that only runs `apt-get install`");
      expect(prompt).toContain("Python 3 (`python3` with its standard library only)");
      expect(prompt).toContain("list `python3-pip` or `python3-venv` when the project needs one");
    }
  });

  test("enforces strict JSON compatibility instructions", () => {
    const prompt = createOrkestratorScriptPrompt(false);

    expect(prompt).toContain("The file must be valid JSON only");
    expect(prompt).toContain("Every command must be a non-empty shell command string");
    expect(prompt).toContain(
      "If `orkestrator-ai.json` already exists, preserve useful existing commands and update safely",
    );
  });
});
