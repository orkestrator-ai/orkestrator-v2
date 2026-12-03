import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { crud } from "./provider-test-support.js";
import {
  createFixture,
  entry,
  mutation,
  revision,
  targetIdFor,
  type Fixture,
} from "./test-support.js";

let fixture: Fixture;

beforeEach(() => {
  fixture = createFixture({ env: {} });
});

afterEach(async () => {
  await fixture.cleanup();
});

async function grokSnapshot(kind: "backend" | "environment" = "environment") {
  return fixture.service.snapshot({ targetId: await targetIdFor(fixture, "grok", kind) });
}

function source(snapshot: Awaited<ReturnType<typeof grokSnapshot>>, sourceId: string) {
  const found = snapshot.sources.find((candidate) => candidate.sourceId === sourceId);
  if (!found) throw new Error(`no source ${sourceId}`);
  return found;
}

describe("Grok adapter", () => {
  test("Grok: native TOML CRUD, compatibility sources read-only and below native", async () => {
    fixture.write(
      "home/.claude.json",
      JSON.stringify({ mcpServers: { shared: { command: "claude-one" } } }),
    );
    fixture.write("home/.grok/config.toml", `[mcp_servers.shared]\ncommand = "grok-one"\n`);
    const { remove } = await crud(fixture, "grok", "grok:user", { kind: "environment" });
    const snapshot = await fixture.service.snapshot({
      targetId: await targetIdFor(fixture, "grok", "environment"),
    });
    expect(entry(snapshot, "grok:user", "shared").status).toBe("effective");
    const compat = entry(snapshot, "grok:compat-claude-user", "shared");
    expect(compat.status).toBe("shadowed");
    expect(compat.actions.edit.supported).toBe(false);
    expect(compat.actions.remove.reason).toContain("Claude Code");
    // Removing the native override reveals the compatibility entry.
    const preview = await fixture.service.validate(
      mutation(snapshot.target.targetId, {
        kind: "remove",
        entryId: entry(snapshot, "grok:user", "shared").entryId,
        expectedRevision: revision(snapshot, "grok:user")!,
      }),
    );
    expect(preview.preview?.revealsEntryId).toBe(compat.entryId);
    await remove();
    expect(
      (Bun.TOML.parse(fixture.read("home/.grok/config.toml")) as any).mcp_servers["fixture-b"],
    ).toBeUndefined();
  });

  test("Grok: [compat] mcps = false marks imported sources excluded", async () => {
    fixture.write("home/.claude.json", JSON.stringify({ mcpServers: { a: { command: "x" } } }));
    fixture.write("home/.grok/config.toml", `[compat.claude]\nmcps = false\n`);
    const snapshot = await fixture.service.snapshot({
      targetId: await targetIdFor(fixture, "grok", "backend"),
    });
    expect(entry(snapshot, "grok:compat-claude-user", "a").status).toBe("policy-excluded");
  });

  test("Grok: enabled = false is shown as disabled and the switch stays gated", async () => {
    fixture.write(
      "home/.grok/config.toml",
      `[mcp_servers.off]\ncommand = "x"\nenabled = false\n\n[mcp_servers.on]\ncommand = "y"\n`,
    );
    const snapshot = await grokSnapshot("backend");
    const off = entry(snapshot, "grok:user", "off");
    expect(off.status).toBe("disabled");
    expect(off.enabled).toBe(false);
    expect(off.preservedFields).toEqual([]);
    expect(off.actions.setEnabled.supported).toBe(false);
    expect(entry(snapshot, "grok:user", "on")).toMatchObject({
      status: "effective",
      enabled: true,
    });
    // An unrelated edit keeps the saved switch exactly as it was.
    await fixture.service.mutate(
      mutation(snapshot.target.targetId, {
        kind: "update",
        entryId: off.entryId,
        expectedRevision: revision(snapshot, "grok:user")!,
        patch: { args: [{ kind: "set", value: "--a" }] },
      }),
    );
    const parsed = Bun.TOML.parse(fixture.read("home/.grok/config.toml")) as any;
    expect(parsed.mcp_servers.off).toEqual({ command: "x", args: ["--a"], enabled: false });
  });

  test("Grok: disabled_mcp_servers disables a server wherever it is defined", async () => {
    fixture.write(
      "home/.claude.json",
      JSON.stringify({ mcpServers: { imported: { command: "c" } } }),
    );
    fixture.write(
      "home/.grok/config.toml",
      `disabled_mcp_servers = ["imported", "native"]\n\n[mcp_servers.native]\ncommand = "n"\n`,
    );
    const snapshot = await grokSnapshot("backend");
    for (const row of [
      entry(snapshot, "grok:user", "native"),
      entry(snapshot, "grok:compat-claude-user", "imported"),
    ]) {
      expect(row.status).toBe("disabled");
      expect(row.statusReason).toContain("disabled_mcp_servers");
      expect(row.enabled).toBe(false);
    }
    expect(snapshot.effective.native).toBeUndefined();
  });

  test("Grok: unknown fields survive an edit", async () => {
    fixture.write(
      "home/.grok/config.toml",
      `# keep me\n[mcp_servers.kept]\ncommand = "x"\ncwd = "/srv"\nsetup = "make"\ntool_timeouts = { search = 30 }\n\n[mcp_servers.kept.oauth]\nclient_id = "abc"\n`,
    );
    const snapshot = await grokSnapshot("backend");
    const kept = entry(snapshot, "grok:user", "kept");
    expect(kept.preservedFields.sort()).toEqual(["cwd", "oauth", "setup", "tool_timeouts"]);
    await fixture.service.mutate(
      mutation(snapshot.target.targetId, {
        kind: "update",
        entryId: kept.entryId,
        expectedRevision: revision(snapshot, "grok:user")!,
        patch: { command: { kind: "set", value: "y" } },
      }),
    );
    const text = fixture.read("home/.grok/config.toml");
    expect(text).toContain("# keep me");
    expect((Bun.TOML.parse(text) as any).mcp_servers.kept).toEqual({
      command: "y",
      cwd: "/srv",
      setup: "make",
      tool_timeouts: { search: 30 },
      oauth: { client_id: "abc" },
    });
  });

  test("Grok: GROK_HOME relocates the native file and the compat switches", async () => {
    const custom = mkdtempSync(path.join(tmpdir(), "mcp-grok-home-"));
    try {
      await fixture.cleanup();
      fixture = createFixture({ env: { GROK_HOME: custom } });
      fixture.write("home/.claude.json", JSON.stringify({ mcpServers: { a: { command: "x" } } }));
      // The default home's switch no longer applies; the relocated one does.
      fixture.write("home/.grok/config.toml", `[compat.claude]\nmcps = true\n`);
      const { remove } = await crud(fixture, "grok", "grok:user");
      const file = path.join(custom, "config.toml");
      expect(
        (Bun.TOML.parse(readFileSync(file, "utf8")) as any).mcp_servers["fixture-b"],
      ).toBeTruthy();
      let snapshot = await grokSnapshot("backend");
      expect(source(snapshot, "grok:user").displayPath).toBe(file);
      await remove();
      const text = readFileSync(file, "utf8");
      Bun.write(file, `${text}\n[compat.claude]\nmcps = false\n`);
      await Bun.sleep(1);
      snapshot = await grokSnapshot("backend");
      expect(entry(snapshot, "grok:compat-claude-user", "a").status).toBe("policy-excluded");
    } finally {
      // The fixture's service writes into custom; settle it first.
      try {
        await fixture.cleanup();
      } finally {
        rmSync(custom, { recursive: true, force: true });
      }
    }
  });

  test("Grok: compat switches come from the user scope and the environment, not the project", async () => {
    fixture.write("home/.claude.json", JSON.stringify({ mcpServers: { a: { command: "x" } } }));
    fixture.write("worktree/.grok/config.toml", `[compat.claude]\nmcps = false\n`);
    let snapshot = await grokSnapshot();
    expect(entry(snapshot, "grok:compat-claude-user", "a").status).toBe("effective");

    fixture.write("home/.grok/config.toml", `[compat.claude]\nmcps = false\n`);
    snapshot = await grokSnapshot();
    expect(entry(snapshot, "grok:compat-claude-user", "a").statusReason).toContain(
      "[compat.claude]",
    );

    // The documented environment variable wins over config.toml, both ways.
    await fixture.cleanup();
    fixture = createFixture({ env: { GROK_CLAUDE_MCPS_ENABLED: "1" } });
    fixture.write("home/.claude.json", JSON.stringify({ mcpServers: { a: { command: "x" } } }));
    fixture.write("home/.grok/config.toml", `[compat.claude]\nmcps = false\n`);
    snapshot = await grokSnapshot();
    expect(entry(snapshot, "grok:compat-claude-user", "a").status).toBe("effective");

    await fixture.cleanup();
    fixture = createFixture({ env: { GROK_CURSOR_MCPS_ENABLED: "false" } });
    fixture.write("home/.cursor/mcp.json", JSON.stringify({ mcpServers: { c: { command: "x" } } }));
    snapshot = await grokSnapshot();
    const cursor = entry(snapshot, "grok:compat-cursor-user", "c");
    expect(cursor.status).toBe("policy-excluded");
    expect(cursor.statusReason).toContain("GROK_CURSOR_MCPS_ENABLED");
  });

  test("Grok: compatibility sources follow Grok's documented priority", async () => {
    fixture.write(".mcp-placeholder", "");
    // A trusted folder, so the project `.mcp.json` takes part in precedence.
    fixture.write(
      "home/.grok/trusted_folders.toml",
      `[folders."${realpathSync(fixture.worktree)}"]\ntrusted = true\n`,
    );
    fixture.write(
      "worktree/.mcp.json",
      JSON.stringify({ mcpServers: { s: { command: "mcp-json" } } }),
    );
    fixture.write(
      "home/.cursor/mcp.json",
      JSON.stringify({ mcpServers: { s: { command: "cursor" } } }),
    );
    fixture.write(
      "home/.claude.json",
      JSON.stringify({ mcpServers: { s: { command: "claude" } } }),
    );
    let snapshot = await grokSnapshot();
    expect(snapshot.effective.s).toBe(entry(snapshot, "grok:compat-claude-user", "s").entryId);
    expect(entry(snapshot, "grok:compat-project-mcp-json", "s").status).toBe("shadowed");
    // `.mcp.json` is not governed by [compat.claude].
    fixture.write("home/.grok/config.toml", `[compat.claude]\nmcps = false\n`);
    snapshot = await grokSnapshot();
    expect(snapshot.effective.s).toBe(entry(snapshot, "grok:compat-cursor-user", "s").entryId);
    expect(entry(snapshot, "grok:compat-project-mcp-json", "s").status).toBe("shadowed");
    // The Cursor user file is one Grok reads, so Cursor says so.
    const cursorSnapshot = await fixture.service.snapshot({
      targetId: await targetIdFor(fixture, "cursor", "backend"),
    });
    expect(source(cursorSnapshot, "cursor:user").sharedWith).toEqual(["grok"]);
  });

  test("Grok: folder trust follows the pinned Grok's repository-root rule", async () => {
    let snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("unknown");

    // Grok compares the store's keys with the repository's canonical root as
    // written (a trailing slash is tolerated, a symlinked spelling is not).
    const canonical = realpathSync(fixture.worktree);
    const trust = (folder: string, trusted: boolean) =>
      fixture.write(
        "home/.grok/trusted_folders.toml",
        `[folders."${folder}"]\ntrusted = ${trusted}\ndecided_at = 1784732898\n`,
      );
    trust(`${canonical}/`, true);
    snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("allowed");

    const symlinked = path.join(fixture.root, "symlinked-worktree");
    symlinkSync(fixture.worktree, symlinked);
    trust(symlinked, true);
    snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("unknown");

    trust(canonical, false);
    fixture.write("worktree/.grok/config.toml", `[mcp_servers.p]\ncommand = "x"\n`);
    snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("excluded");
    expect(entry(snapshot, "grok:project", "p").status).toBe("policy-excluded");

    // A grant on a parent folder does not cover a repository below it.
    trust(realpathSync(fixture.root), true);
    snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("unknown");
  });

  test("Grok: only the store shape Grok writes is a trust decision", async () => {
    const canonical = realpathSync(fixture.worktree);
    // Grok 1.0.70 reads each of these as untrusted, so none is a grant here.
    for (const body of [
      `[folders]\n"${canonical}" = true\n`,
      `[folders]\n"${canonical}" = "trusted"\n`,
      `[[folders]]\npath = "${canonical}"\ntrusted = true\n`,
      `[folders."${canonical}"]\ntrust = true\n`,
      `[folders."${canonical}"]\ntrusted = "trusted"\n`,
    ]) {
      fixture.write("home/.grok/trusted_folders.toml", body);
      expect(source(await grokSnapshot(), "grok:project").trust).toBe("unknown");
    }
  });

  test("Grok: the project file and Claude's private entry follow folder trust", async () => {
    const canonical = realpathSync(fixture.worktree);
    fixture.write(
      "home/.claude.json",
      JSON.stringify({ projects: { [fixture.worktree]: { mcpServers: { l: { command: "x" } } } } }),
    );
    fixture.write("home/.grok/requirements.toml", `[mcp_servers.p]\ncommand = "org"\n`);
    fixture.write("worktree/.grok/config.toml", `[mcp_servers.p]\ncommand = "project"\n`);
    fixture.write("home/.grok/trusted_folders.toml", `[folders."${canonical}"]\ntrusted = false\n`);
    let snapshot = await grokSnapshot();
    const local = entry(snapshot, "grok:compat-claude-local", "l");
    expect(local.status).toBe("policy-excluded");
    expect(local.statusReason).toContain("declined to trust");
    expect(source(snapshot, "grok:compat-claude-local").trust).toBe("excluded");

    // requirements.toml outranks the project file even once it is trusted.
    fixture.write("home/.grok/trusted_folders.toml", `[folders."${canonical}"]\ntrusted = true\n`);
    snapshot = await grokSnapshot();
    expect(entry(snapshot, "grok:compat-claude-local", "l").status).toBe("effective");
    expect(snapshot.effective.p).toBe(entry(snapshot, "grok:requirements-user", "p").entryId);
    expect(entry(snapshot, "grok:project", "p").status).toBe("shadowed");
  });

  // docs/todo/mcp/0039, task 18: with project resources off, a Grok session
  // does not start an undecided folder's project servers, so the snapshot
  // must not report them as the definitions in use.
  test.each([
    ["no decision", undefined, "policy-excluded", "until you trust the repository"],
    ["a declined folder", false, "policy-excluded", "declined to trust"],
    ["a trusted folder", true, "effective", undefined],
  ] as const)(
    "Grok: project and in-project compatibility rows in %s",
    async (_, trusted, status, reason) => {
      if (trusted !== undefined) {
        fixture.write(
          "home/.grok/trusted_folders.toml",
          `[folders."${realpathSync(fixture.worktree)}"]\ntrusted = ${trusted}\n`,
        );
      }
      fixture.write("worktree/.grok/config.toml", `[mcp_servers.p]\ncommand = "project"\n`);
      fixture.write("worktree/.mcp.json", JSON.stringify({ mcpServers: { j: { command: "x" } } }));
      fixture.write(
        "worktree/.cursor/mcp.json",
        JSON.stringify({ mcpServers: { c: { command: "x" } } }),
      );
      fixture.write(
        "home/.claude.json",
        JSON.stringify({
          projects: { [fixture.worktree]: { mcpServers: { l: { command: "x" } } } },
        }),
      );
      const snapshot = await grokSnapshot();
      for (const [sourceId, name] of [
        ["grok:project", "p"],
        ["grok:compat-project-mcp-json", "j"],
        ["grok:compat-cursor-project", "c"],
        ["grok:compat-claude-local", "l"],
      ] as const) {
        const row = entry(snapshot, sourceId, name);
        expect({ sourceId, status: row.status }).toEqual({ sourceId, status });
        if (reason) expect(row.statusReason).toContain(reason);
        expect(snapshot.effective[name] === row.entryId).toBe(status === "effective");
      }
      // The source keeps its own trust verdict beside the row status.
      expect(source(snapshot, "grok:project").trust).toBe(
        trusted === undefined ? "unknown" : trusted ? "allowed" : "excluded",
      );
    },
  );

  test("Grok: an undecided folder's project row lets the same-name user row win", async () => {
    fixture.write("home/.grok/config.toml", `[mcp_servers.shared]\ncommand = "user"\n`);
    fixture.write("worktree/.grok/config.toml", `[mcp_servers.shared]\ncommand = "project"\n`);
    let snapshot = await grokSnapshot();
    expect(entry(snapshot, "grok:project", "shared").status).toBe("policy-excluded");
    expect(entry(snapshot, "grok:project", "shared").statusReason).toContain(
      "turn project resources on",
    );
    expect(snapshot.effective.shared).toBe(entry(snapshot, "grok:user", "shared").entryId);
    expect(entry(snapshot, "grok:user", "shared").status).toBe("effective");

    // Turning project resources on runs Grok with the gate off: the project wins.
    fixture.environment.agentSettings = { executionPolicy: { projectResources: true } };
    snapshot = await grokSnapshot();
    expect(snapshot.effective.shared).toBe(entry(snapshot, "grok:project", "shared").entryId);
    expect(entry(snapshot, "grok:user", "shared").status).toBe("shadowed");
  });

  test("Grok: a container with project resources off uses its own folder trust", async () => {
    fixture.environment.environmentType = "containerized";
    fixture.environment.containerId = "fixture-container";
    fixture.containerFiles.set(
      "/home/node/.grok/config.toml",
      '[mcp_servers.shared]\ncommand = "user"\n',
    );
    fixture.containerFiles.set(
      "/workspace/.grok/config.toml",
      '[mcp_servers.shared]\ncommand = "project"\n',
    );
    fixture.containerFiles.set("/workspace/.mcp.json", '{"mcpServers":{"compat":{"command":"x"}}}');
    fixture.write("home/.grok/config.toml", "[folder_trust]\nenabled = false\n");

    const expectProjectEffective = async () => {
      const snapshot = await grokSnapshot();
      expect(snapshot.effective.shared).toBe(entry(snapshot, "grok:project", "shared").entryId);
      expect(entry(snapshot, "grok:compat-project-mcp-json", "compat").status).toBe("effective");
    };
    await expectProjectEffective();
    fixture.environment.agentSettings = { executionPolicy: { projectResources: false } };
    const snapshot = await grokSnapshot();
    expect(entry(snapshot, "grok:project", "shared").status).toBe("policy-excluded");
    expect(entry(snapshot, "grok:compat-project-mcp-json", "compat").status).toBe(
      "policy-excluded",
    );
    expect(snapshot.effective.shared).toBe(entry(snapshot, "grok:user", "shared").entryId);
    fixture.containerFiles.set(
      "/home/node/.grok/trusted_folders.toml",
      '[folders."/workspace"]\ntrusted = true\n',
    );
    await expectProjectEffective();
  });

  test.each(["add", "rename"] as const)(
    "Grok: an excluded project %s preview keeps the user row effective",
    async (kind) => {
      fixture.write("home/.grok/config.toml", '[mcp_servers.shared]\ncommand = "user"\n');
      fixture.write("worktree/.grok/config.toml", '[mcp_servers.original]\ncommand = "project"\n');
      const snapshot = await grokSnapshot();
      const sourceId = "grok:project";
      const expectedRevision = revision(snapshot, sourceId)!;
      const change = mutation(
        snapshot.target.targetId,
        kind === "add"
          ? {
              kind,
              sourceId,
              expectedRevision,
              definition: { name: "shared", transport: "stdio", command: "project" },
            }
          : {
              kind,
              entryId: entry(snapshot, sourceId, "original").entryId,
              expectedRevision,
              newName: "shared",
            },
      );
      const preview = (await fixture.service.validate(change)).preview;
      expect(preview?.shadowsEntryId).toBeUndefined();
      expect(preview?.revealsEntryId).toBeUndefined();
      expect(preview?.warnings).toContain(entry(snapshot, sourceId, "original").statusReason!);
      await fixture.service.mutate(change);
      const saved = await grokSnapshot();
      expect(entry(saved, sourceId, "shared").status).toBe("policy-excluded");
      expect(saved.effective.shared).toBe(entry(saved, "grok:user", "shared").entryId);
    },
  );

  test("Grok: a linked worktree takes its main checkout's trust", async () => {
    fixture.write("main/.git/worktrees/wt/commondir", "../..\n");
    fixture.write(
      "worktree/.git",
      `gitdir: ${path.join(fixture.root, "main/.git/worktrees/wt")}\n`,
    );
    const main = realpathSync(path.join(fixture.root, "main"));
    const store = (body: string) => fixture.write("home/.grok/trusted_folders.toml", body);

    // The worktree's own grant is ignored.
    store(`[folders."${realpathSync(fixture.worktree)}"]\ntrusted = true\n`);
    let snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("unknown");
    expect(source(snapshot, "grok:project").trustReason).toContain("main checkout");

    store(
      `[folders."${realpathSync(fixture.worktree)}"]\ntrusted = false\n[folders."${main}"]\ntrusted = true\n`,
    );
    snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("allowed");
    expect(source(snapshot, "grok:project").trustReason).toContain("main checkout");

    store(`[folders."${main}"]\ntrusted = false\n`);
    snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("excluded");
  });

  test("Grok: a policy with project resources on runs Grok with the gate off", async () => {
    fixture.write(
      "home/.grok/trusted_folders.toml",
      `[folders."${realpathSync(fixture.worktree)}"]\ntrusted = false\n`,
    );
    fixture.environment.agentSettings = { executionPolicy: { projectResources: true } };
    const snapshot = await grokSnapshot();
    expect(source(snapshot, "grok:project").trust).toBe("allowed");
    expect(source(snapshot, "grok:project").trustReason).toContain("folder trust off");
  });
});
