import { describe, expect, test } from "bun:test";
import { type AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import { renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail-carrier";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";

import { MailDraftFocus } from "../src/core/mail-draft-focus.js";
import { claudeTmuxDraftKey, TmuxSubmitHeldByDraftError } from "../src/core/tmux/draft-hold.js";
import {
  createHandlers,
  encodeCwd,
  invoke,
  noProjectNotes,
  waitFor,
  withFakeTmuxRuntime,
} from "./tmux-test-harness.js";

const carrier = renderAgentMailCarrier({
  version: 1,
  id: "mail-1",
  threadId: "mail-1",
  requestId: "request-1",
  createdAt: "2026-11-05T10:00:00.000Z",
  from: {
    kind: "tab",
    projectId: "project-1",
    environmentId: "env-2",
    tabId: "startup-agent",
    incarnationId: "incarnation-1",
    agent: "codex",
    title: "Codex 1",
  },
  toEnvironmentId: "env-1",
  toTabId: "tab-mail",
  toIncarnationId: "incarnation-2",
  subject: 'Quotes " and <tags> & a\nnew line',
  body: 'Line one\nLine "two" with </orkestrator-peer-message> and \u001b[1mbold\u001b[0m',
  bodyBytes: 60,
  trust: "same-project",
  injectDepth: 0,
  threadDepth: 0,
  placement: "injected",
  revision: 1,
} satisfies AgentMailMessage);

describe("Claude tmux mail delivery", () => {
  test("pastes the carrier unchanged, and the transcript read returns its row unchanged", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, alive, home, worktree, log }) => {
      const context = {
        storage: {
          getEnvironment: async () => environment,
          kanban: noProjectNotes,
          mailDraftFocus: new MailDraftFocus(),
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      const args = { tabId: "tab-mail", environmentId: environment.id };
      const status = (await invoke(handlers, "claude_tmux_start", args, context)) as {
        session_id: string;
        tmux_session: string;
      };

      await invoke(handlers, "claude_tmux_submit_queued", { ...args, text: carrier }, context);

      // The escaped payload holds nothing the terminal could act on, or that
      // could end the bracketed paste.
      expect(carrier).not.toContain("\u001b");
      expect(
        await fs.readFile(
          path.join(alive, `buffer-claude-tmux-input-${status.tmux_session}`),
          "utf8",
        ),
      ).toBe(carrier);
      expect(await fs.readFile(log, "utf8")).toContain(
        `paste-buffer -p -d -b claude-tmux-input-${status.tmux_session}`,
      );

      const line = {
        type: "user",
        uuid: "delivered",
        message: { role: "user", content: carrier },
      };
      const transcriptDir = path.join(home, ".claude", "projects", encodeCwd(worktree));
      await fs.mkdir(transcriptDir, { recursive: true });
      await fs.writeFile(
        path.join(transcriptDir, `${status.session_id}.jsonl`),
        `${JSON.stringify(line)}\n`,
      );
      await expect(invoke(handlers, "claude_tmux_transcript", args, context)).resolves.toEqual(
        expect.objectContaining({ lines: [line], earlierCursor: null }),
      );

      await invoke(handlers, "claude_tmux_stop", args, context);
    });
  });

  test("a draft focused while the submission waits under the tmux locks gets nothing typed", async () => {
    const handlers = createHandlers();

    await withFakeTmuxRuntime(async ({ environment, log }) => {
      const focus = new MailDraftFocus();
      let blockRead: Promise<void> | undefined;
      let reading: (() => void) | undefined;
      const context = {
        storage: {
          // The environment read runs under the environment lock, as other
          // tmux work on this environment would hold it.
          getEnvironment: async () => {
            reading?.();
            await blockRead;
            return environment;
          },
          kanban: noProjectNotes,
          mailDraftFocus: focus,
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      const args = { tabId: "tab-held", environmentId: environment.id };
      await invoke(handlers, "claude_tmux_start", args, context);

      let unblock: (() => void) | undefined;
      blockRead = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const submission = invoke(
        handlers,
        "claude_tmux_submit_queued",
        { ...args, text: "held back" },
        context,
      );
      await entered;
      focus.report("editor", 1, claudeTmuxDraftKey(environment.id, args.tabId));
      unblock?.();
      await expect(submission).rejects.toBeInstanceOf(TmuxSubmitHeldByDraftError);
      expect(await fs.readFile(log, "utf8")).not.toContain("paste-buffer");

      // Released, the same text is typed once.
      reading = undefined;
      blockRead = undefined;
      focus.report("editor", 2, null);
      await invoke(handlers, "claude_tmux_submit_queued", { ...args, text: "now" }, context);
      expect(await fs.readFile(log, "utf8")).toContain("paste-buffer");

      await invoke(handlers, "claude_tmux_stop", args, context);
    });
  });

  test("a draft focused while tmux loads the paste buffer gets nothing pasted or entered", async () => {
    const named: string[] = [];
    const handlers = createHandlers({
      prepareEnvironmentFirstPrompt: async (_environmentId, prompt) => {
        named.push(prompt);
      },
    });

    await withFakeTmuxRuntime(async ({ environment, log, alive }) => {
      const focus = new MailDraftFocus();
      const context = {
        storage: {
          getEnvironment: async () => environment,
          kanban: noProjectNotes,
          mailDraftFocus: focus,
        },
        emit: () => undefined,
        appRoot: "",
        resourceRoot: "",
      };
      const args = { tabId: "tab-loading", environmentId: environment.id };
      const status = (await invoke(handlers, "claude_tmux_start", args, context)) as {
        tmux_session: string;
      };
      const logBefore = await fs.readFile(log, "utf8");

      // Both locks are taken and the first focus check has passed; the fake
      // holds load-buffer open until the test releases it.
      await fs.writeFile(path.join(alive, "load-buffer.barrier"), "");
      const submission = invoke(
        handlers,
        "claude_tmux_submit_queued",
        { ...args, text: "held back" },
        context,
      );
      await waitFor(() => existsSync(path.join(alive, "load-buffer.started")));
      focus.report("editor", 1, claudeTmuxDraftKey(environment.id, args.tabId));
      await fs.writeFile(path.join(alive, "load-buffer.release"), "");
      await expect(submission).rejects.toBeInstanceOf(TmuxSubmitHeldByDraftError);

      const during = (await fs.readFile(log, "utf8")).slice(logBefore.length);
      expect(during).toContain("load-buffer");
      expect(during).not.toContain("paste-buffer");
      expect(during).not.toContain("Enter");
      expect(during).toContain(`delete-buffer -b claude-tmux-input-${status.tmux_session}`);
      expect(existsSync(path.join(alive, `buffer-claude-tmux-input-${status.tmux_session}`))).toBe(
        false,
      );

      // The refused submission typed nothing, so the first prompt the person
      // sends still names the environment.
      await fs.rm(path.join(alive, "load-buffer.barrier"));
      focus.report("editor", 2, null);
      await invoke(handlers, "claude_tmux_submit", { ...args, text: "typed first" }, context);
      expect(named).toEqual(["typed first"]);

      // Released, one retry types the queued text once.
      await invoke(handlers, "claude_tmux_submit_queued", { ...args, text: "now" }, context);
      const after = (await fs.readFile(log, "utf8")).slice(logBefore.length);
      expect(after.match(/paste-buffer/g)).toHaveLength(2);
      expect(
        await fs.readFile(
          path.join(alive, `buffer-claude-tmux-input-${status.tmux_session}`),
          "utf8",
        ),
      ).toBe("now");

      await invoke(handlers, "claude_tmux_stop", args, context);
    });
  });
});
