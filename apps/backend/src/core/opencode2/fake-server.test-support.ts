/**
 * A stateful fake of the OpenCode 2.x routes the provider uses, shaped like
 * the pinned 2.2.6 server (`{ data }` envelopes, `idle` rows at run ends,
 * input-id idempotency that answers a conflicting reuse with the original).
 * Test-only. Runs are driven by the test (`finishRun`), not by a model.
 */
import { OpenCode2Client } from "./client.js";
import { OPENCODE2_REVIEW_SHELL_PLUGIN_ID } from "./review-shell-plugin.js";

type Row = Record<string, unknown> & { id: string; type: string };

export interface FakeOpenCode2Session {
  id: string;
  rows: Row[];
  inbox: Row[];
  running: boolean;
  model?: unknown;
  /** API-managed instruction entries, by key (`/api/experimental/session/:id/instructions`). */
  instructions?: Record<string, unknown>;
  /** The session's own permission rules (`permissions` on the wire). */
  rules?: unknown[];
  metadata?: Record<string, unknown>;
  /** Pending permission requests. */
  permissions: Array<{
    id: string;
    sessionID: string;
    action: string;
    resources: string[];
    metadata?: Record<string, unknown>;
  }>;
  forms: Array<{
    id: string;
    sessionID: string;
    title: string;
    fields: unknown;
    metadata?: Record<string, unknown>;
  }>;
  replies: Array<{
    kind: "permission" | "form";
    id: string;
    decision?: string;
    answer?: unknown;
  }>;
  /** `Session.Info` fields the provider reads beyond the id. */
  info: Record<string, unknown>;
  agent?: string;
  title?: string;
  archived?: boolean;
  parentID?: string;
  revert?: { messageID: string };
  /** `time.busy`/`time.idle` as 2.2.6 keeps them: when the newest run started and settled. */
  busy?: { busy?: number; idle?: number };
}

/** A `Model.Info` row as `/api/model` lists it, settings (and their key) included. */
export function fakeOpenCode2Model(
  providerID: string,
  id: string,
  variants: string[] = [],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    modelID: id,
    providerID,
    type: "chat",
    name: id,
    settings: { apiKey: "fake-provider-key", baseURL: "http://127.0.0.1:1/v1" },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: variants.map((variant) => ({ id: variant, settings: { reasoningEffort: variant } })),
    status: "active",
    enabled: true,
    limit: { context: 16000, output: 2000 },
    ...extra,
  };
}

export interface FakeOpenCode2Attempt {
  id: string;
  integrationID: string;
  methodID: string;
  answer?: unknown;
  mode: "auto" | "code";
  status: "pending" | "complete" | "failed" | "expired";
  /** The code `complete` was sent, for a `code` attempt. */
  code?: string;
}

export interface FakeOpenCode2ShellJob {
  id: string;
  kind: "shell";
  sessionID: string;
  shellID: string;
  command: string;
  status: "running" | "completed" | "error" | "cancelled";
  time: { started: number; completed?: number };
}

/** A non-shell background job (`Job.Info`, 2.4.4) the fake lists and reports. */
export type FakeOpenCode2Job = {
  id: string;
  sessionID: string;
  status: "running" | "completed" | "error" | "cancelled";
  title?: string;
  time: { started: number; completed?: number };
} & (
  | { kind: "subagent"; childSessionID: string; agent: string; description: string }
  | { kind: "image"; path: string; model: string }
  | { kind: "video"; path: string }
  | { kind: "codemode" }
);

/** The `metadata.source` 2.4.4 writes on each kind's report. */
const JOB_REPORT_SOURCE: Record<FakeOpenCode2Job["kind"], string> = {
  subagent: "subagent",
  image: "generate_image",
  video: "generate_video",
  codemode: "codemode",
};

export class FakeOpenCode2Server {
  readonly sessions = new Map<string, FakeOpenCode2Session>();
  readonly calls: Array<{ method: string; path: string; body?: unknown }> = [];
  /** Answer the next prompt with this status and body instead of admitting it. */
  failNextPrompt?: { status: number; body?: unknown } | "network";
  /** Admit the next prompt but answer 502, as when only the acknowledgement is lost. */
  loseNextPromptAck = false;
  /** Answer the next form reply with this status and body instead of applying it. */
  failNextFormReply?: { status: number; body?: unknown };
  /** Answer the next form reject (`DELETE .../form/:id`) with this status instead of applying it. */
  failNextFormReject?: { status: number; body?: unknown };
  /** Runtime MCP servers by name, as `PUT /api/experimental/mcp/:server` left them. */
  readonly mcp = new Map<string, { config: unknown; status: string }>();
  /** The status a newly added MCP server reports (`connected` unless a test says otherwise). */
  mcpAddStatus = "connected";
  /** Session updates to drop silently (a write that did not persist). */
  dropNextSessionUpdate = false;
  /**
   * Called when a prompt wakes an idle session (a new run starts), with the
   * prompt's text; a test that wants runs answered by themselves calls
   * {@link finishRun} from it. Unset, runs wait for the test.
   */
  onRunStarted?: (sessionId: string, text: string) => void;
  /** Session ids `POST /api/session/:id/interrupt` reached, in order, running or not. */
  readonly interrupts: string[] = [];
  /**
   * Background shell jobs (`GET /api/experimental/job`), as 2.3.1 lists them:
   * from the moment a command moves to the background until its report is
   * admitted to its session.
   */
  readonly backgroundShells: FakeOpenCode2ShellJob[] = [];
  /** Shell ids `DELETE /api/shell/:id` reached, in order. */
  readonly shellRemovals: string[] = [];
  /**
   * Background jobs of every other kind (sub-agents started with
   * `addChildSession(…, { job: true })`, images, videos, Code Mode scripts),
   * listed beside {@link backgroundShells}.
   */
  readonly backgroundJobs: FakeOpenCode2Job[] = [];
  /** Job ids `POST /api/experimental/job/:id/cancel` reached, in order. */
  readonly jobCancels: string[] = [];
  /** Publish `experimental.job.updated` as 2.4.4 does (tests of the polling path turn it off). */
  emitJobEvents = true;
  /** Session ids `DELETE /api/session/:id` reached, in order. */
  readonly deletions: string[] = [];
  /** Inbox items `DELETE /api/session/:id/inbox/:inputId` removed, in order. */
  readonly withdrawals: Array<{ sessionId: string; inputId: string }> = [];
  /** Fail the next inbox withdraw with this status. */
  failNextWithdraw?: number;
  /**
   * Called with every request's method and path before the fake answers it, so
   * a test can change state between two reads of one snapshot.
   */
  onRequest?: (method: string, path: string) => void;
  /** `/api/model`; tests replace it. The default is one fixture model with variants. */
  models: Array<Record<string, unknown>> = [
    fakeOpenCode2Model("fixture", "fixture", ["low", "high"]),
  ];
  defaultModel: Record<string, unknown> | null = null;
  plugins: Array<Record<string, unknown>> = [
    {
      id: "opencode.agent",
      source: { type: "builtin" },
      features: { server: true },
      state: { status: "active" },
    },
    // A reviewer's turn is refused without it (`turn-grants.ts`).
    { id: OPENCODE2_REVIEW_SHELL_PLUGIN_ID, state: { status: "active" } },
  ];
  agents: Array<Record<string, unknown>> = [
    { id: "build", name: "Build", mode: "primary", hidden: false, description: "Default" },
    { id: "plan", name: "Plan", mode: "primary", hidden: false, description: "Read-only" },
    { id: "general", name: "General", mode: "subagent", hidden: false },
    { id: "title", name: "Title", mode: "primary", hidden: true },
  ];
  commands: Array<Record<string, unknown>> = [
    { name: "init", description: "guided AGENTS.md setup" },
    { name: "review", description: "review changes" },
  ];
  providers: Array<Record<string, unknown>> = [
    { id: "fixture", name: "Fixture", activation: "enabled", settings: { apiKey: "fake" } },
  ];
  /** `/api/credential`, values included, as the real list answers them. */
  readonly credentials: Array<{
    id: string;
    integrationID: string;
    label: string;
    active: boolean;
    value: unknown;
  }> = [];
  /**
   * `/api/integration` rows without their `connections`, which are derived
   * from {@link credentials} as the real server reports them. Tests set it.
   */
  integrations: Array<Record<string, unknown>> = [];
  /** OAuth attempts the connect route opened, by attempt id. */
  readonly attempts = new Map<string, FakeOpenCode2Attempt>();
  /** What the next OAuth connect answers. */
  nextAttempt: { url: string; instructions: string; mode: "auto" | "code" } = {
    url: "https://example.invalid/device",
    instructions: "Enter code: ABCD-EFGH",
    mode: "auto",
  };
  private readonly server: ReturnType<typeof Bun.serve>;
  private events = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private seq = new Map<string, number>();
  private counter = 0;

  constructor(beforeResponse?: () => Promise<void>) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        beforeResponse ? beforeResponse().then(() => this.handle(request)) : this.handle(request),
    });
  }

  /** Where the fake listens, for a test that builds its own connection. */
  get baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  client(options: { inProcess?: boolean } = {}): OpenCode2Client {
    const fetchFromFixture = (input: RequestInfo | URL, init?: RequestInit) =>
      this.handle(new Request(input, init));
    return new OpenCode2Client({
      baseUrl: this.baseUrl,
      password: "pw",
      directory: "/work",
      timeoutMs: 2_000,
      // The combined changed-tests run shares global fetch with GitHub stubs.
      ...(options.inProcess
        ? { fetch: Object.assign(fetchFromFixture, { preconnect: () => {} }) }
        : {}),
    });
  }

  stop(): void {
    for (const controller of this.events) {
      try {
        controller.close();
      } catch {}
    }
    this.server.stop(true);
  }

  /** Settle the running run: deliver what the run would have answered, then `idle`. */
  finishRun(
    sessionId: string,
    outcome: "succeeded" | "interrupted" | "failed" = "succeeded",
    answer?: string,
  ): void {
    const session = this.sessions.get(sessionId)!;
    this.drainInbox(session);
    session.rows.push({
      id: this.id("msg"),
      type: "assistant",
      content: answer === undefined ? [] : [{ type: "text", text: answer }],
      time: { created: 1 },
    });
    session.rows.push({ id: this.id("msg"), type: "idle", outcome, time: { created: 1 } });
    session.running = false;
    session.info.outcome = outcome;
    session.busy = { ...session.busy, idle: Date.now() };
    this.emit(sessionId, "session.execution.succeeded");
  }

  /**
   * The server stops under the running run, as a backend restart's reaper or
   * a crash leaves it on 2.2.6 (`restart-cut.ts`): the run is no longer
   * active, its response ends `aborted`, no `idle` row is written, and the
   * session keeps a `time.busy` newer than its `time.idle`.
   */
  /**
   * The running run reaches a step boundary: once no card is parked, the
   * steers held behind one join the run, in the order they were sent.
   */
  stepBoundary(sessionId: string): void {
    const session = this.sessions.get(sessionId)!;
    if (!session.running || this.hasParkedCard(session)) return;
    for (const held of this.takeHeldSteers(session)) this.drainOne(session, held);
  }

  stopMidRun(sessionId: string): void {
    const session = this.sessions.get(sessionId)!;
    session.rows.push({
      id: this.id("msg"),
      type: "assistant",
      content: [],
      error: { type: "aborted", message: "Step interrupted" },
      time: { created: 1, completed: 1 },
    });
    session.running = false;
  }

  /**
   * A child session a `subagent` call created under `parentId`. On 2.3.0 it
   * runs in the background while its parent's run settles.
   */
  addChildSession(parentId: string, options: { running?: boolean; job?: boolean } = {}): string {
    const id = this.id("ses");
    if (options.job) {
      const job: FakeOpenCode2Job = {
        id,
        kind: "subagent",
        sessionID: parentId,
        status: "running",
        title: "child",
        time: { started: Date.now() },
        childSessionID: id,
        agent: "general",
        description: "child",
      };
      this.backgroundJobs.push(job);
      this.emitJob(job);
    }
    this.sessions.set(id, {
      id,
      parentID: parentId,
      rows: [],
      inbox: [],
      running: options.running ?? true,
      agent: "general",
      permissions: [],
      forms: [],
      replies: [],
      info: {
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      busy: { busy: Date.now() },
    });
    return id;
  }

  /**
   * The child goes idle and reports to its parent as 2.4.4 does: a
   * `synthetic` `<background-result kind="subagent">` row in the parent,
   * which then runs (`wake`).
   */
  reportChild(
    childId: string,
    state: "completed" | "error" | "cancelled" = "completed",
    body = "done",
    wake = true,
  ): void {
    const child = this.sessions.get(childId)!;
    child.running = false;
    child.busy = { ...child.busy, idle: Date.now() };
    const job = this.backgroundJobs.findIndex((entry) => entry.id === childId);
    if (job >= 0) {
      const [settled] = this.backgroundJobs.splice(job, 1);
      this.emitJob({
        ...settled!,
        status: state,
        time: { ...settled!.time, completed: Date.now() },
      });
    }
    const parent = this.sessions.get(child.parentID!)!;
    parent.rows.push({
      id: this.id("msg"),
      type: "synthetic",
      description: "child",
      metadata: { source: "subagent", childID: childId, agent: "General", state },
      text: `<background-result kind="subagent" sessionID="${childId}" state="${state}" description="child">\n${body}\n</background-result>`,
      time: { created: 1 },
    });
    if (wake) parent.running = true;
    this.emit(parent.id, "session.synthetic");
  }

  /**
   * A shell command of `sessionId` moves to the background, as 2.3.1 moves a
   * foreground command whose timeout expired (or one run with `background:
   * true`): its job is listed while it runs. Returns the shell id.
   */
  addBackgroundShell(sessionId: string, command = "bun test"): string {
    const shellID = this.id("shl");
    const job: FakeOpenCode2ShellJob = {
      id: shellID,
      kind: "shell",
      sessionID: sessionId,
      shellID,
      command,
      status: "running",
      time: { started: Date.now() },
    };
    this.backgroundShells.push(job);
    this.emitJob(job);
    this.pushRow(sessionId, {
      type: "assistant",
      content: [
        {
          type: "tool",
          id: this.id("call"),
          name: "shell",
          state: { status: "completed", metadata: { status: "running", shellID } },
        },
      ],
    });
    return shellID;
  }

  /**
   * The background command ends and reports to its session as 2.4.4 does: a
   * `synthetic` `<background-result kind="shell">` row (`metadata.source:
   * "shell"`, with its `jobID`)
   * that wakes the session (`wake`), after which the job is no longer listed.
   */
  finishBackgroundShell(
    shellId: string,
    state: "completed" | "error" | "cancelled" = "completed",
    output = "ok",
    wake = true,
  ): void {
    const index = this.backgroundShells.findIndex((job) => job.shellID === shellId);
    const job = this.backgroundShells[index]!;
    this.backgroundShells.splice(index, 1);
    this.emitJob({ ...job, status: state, time: { ...job.time, completed: Date.now() } });
    const session = this.sessions.get(job.sessionID)!;
    session.rows.push({
      id: this.id("msg"),
      type: "synthetic",
      description: job.command,
      metadata: {
        source: "shell",
        shellID: shellId,
        jobID: shellId,
        state,
        truncated: false,
        exit: 0,
      },
      text: `<background-result kind="shell" id="${shellId}" state="${state}" command="${job.command}">\n${output}\n</background-result>`,
      time: { created: Date.now() },
    });
    if (wake) session.running = true;
    this.emit(session.id, "session.synthetic");
  }

  /**
   * A job of another kind moves to the background in `sessionId`, as
   * `generate_video`, `generate_image` or a backgrounded Code Mode script
   * does (2.4.x); its job is listed and announced while it runs. Returns its id.
   */
  addBackgroundJob(
    sessionId: string,
    kind: "image" | "video" | "codemode",
    path = kind === "image" ? "out.png" : "out.mp4",
  ): string {
    const id = this.id(kind === "codemode" ? "cm" : kind === "video" ? "vid" : "img");
    const base = {
      id,
      sessionID: sessionId,
      status: "running" as const,
      time: { started: Date.now() },
    };
    const job: FakeOpenCode2Job =
      kind === "image"
        ? { ...base, kind, path, model: "fixture/painter" }
        : kind === "video"
          ? { ...base, kind, path }
          : { ...base, kind, title: "Code Mode script" };
    this.backgroundJobs.push(job);
    this.emitJob(job);
    return id;
  }

  /**
   * The job settles and reports to its session as 2.4.4 does: a `synthetic`
   * `<background-result kind="…">` row (`metadata: { source, jobID, state,
   * path }`) that wakes the session (`wake`), after which it is not listed.
   */
  finishBackgroundJob(
    jobId: string,
    state: "completed" | "error" | "cancelled" = "completed",
    body = "Saved out.mp4",
    wake = true,
  ): void {
    const index = this.backgroundJobs.findIndex((job) => job.id === jobId);
    const job = this.backgroundJobs[index]!;
    if (job.kind === "subagent") return this.reportChild(job.childSessionID, state, body, wake);
    this.backgroundJobs.splice(index, 1);
    this.emitJob({ ...job, status: state, time: { ...job.time, completed: Date.now() } });
    const session = this.sessions.get(job.sessionID)!;
    session.rows.push({
      id: this.id("msg"),
      type: "synthetic",
      description:
        job.kind === "video"
          ? "Video generation"
          : job.kind === "image"
            ? "Image generation"
            : "Script",
      metadata: {
        source: JOB_REPORT_SOURCE[job.kind],
        jobID: jobId,
        state,
        ...("path" in job ? { path: job.path } : {}),
      },
      text: `<background-result kind="${job.kind}" id="${jobId}" state="${state}">\n${body}\n</background-result>`,
      time: { created: Date.now() },
    });
    if (wake) session.running = true;
    this.emit(session.id, "session.synthetic");
  }

  /** Publish `experimental.job.updated` (ephemeral) for `job`, unless {@link emitJobEvents} is off. */
  emitJob(job: FakeOpenCode2ShellJob | FakeOpenCode2Job): void {
    if (!this.emitJobEvents) return;
    this.broadcast(
      `data: ${JSON.stringify({ id: this.id("evt"), created: Date.now(), type: "experimental.job.updated", data: { info: job } })}\n\n`,
    );
  }

  /** Append a history row as the server would (a tool-call response, a shell row, …). */
  pushRow(sessionId: string, row: Record<string, unknown> & { type: string; id?: string }): string {
    const id = row.id ?? this.id("msg");
    this.sessions.get(sessionId)!.rows.push({ time: { created: 1 }, ...row, id } as Row);
    return id;
  }

  /** Replace a history row in place, the way a late tool result lands on its response. */
  reviseRow(sessionId: string, id: string, patch: Record<string, unknown>): void {
    const session = this.sessions.get(sessionId)!;
    const index = session.rows.findIndex((row) => row.id === id);
    session.rows[index] = { ...session.rows[index]!, ...patch };
    this.emit(sessionId, "session.tool.success", { assistantMessageID: id }, false);
  }

  /** Send one event to every open stream; `durable: false` sends an ephemeral one. */
  emitEvent(
    sessionId: string,
    type: string,
    data: Record<string, unknown> = {},
    durable = true,
  ): void {
    this.emit(sessionId, type, data, durable);
  }

  /** Advance the durable sequence as if one event was missed by observers. */
  skipDurableEvent(sessionId: string): void {
    this.seq.set(sessionId, (this.seq.get(sessionId) ?? 0) + 1);
  }

  /** `GET /api/event` connections opened so far. */
  eventConnections = 0;

  /** Write the real server's idle keepalive, a `: heartbeat` comment, to every open stream. */
  heartbeat(): void {
    this.broadcast(": heartbeat\n\n");
  }

  /** End every open `/api/event` body from the server side, as a dropped subscriber sees it. */
  endEvents(): void {
    for (const controller of Array.from(this.events)) {
      this.events.delete(controller);
      try {
        controller.close();
      } catch {}
    }
  }

  /** A fresh `msg_`/`ses_`/`per_`/`frm_` id in the server's ascending format. */
  nextId(prefix: string): string {
    return this.id(prefix);
  }

  /**
   * Finish an OAuth attempt as the provider would: store `value` as the
   * integration's active credential and report the attempt complete.
   */
  completeAttempt(attemptId: string, value: unknown): void {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) throw new Error(`no attempt ${attemptId}`);
    this.addCredential(attempt.integrationID, value);
    attempt.status = "complete";
  }

  private addCredential(integrationID: string, value: unknown, label = "default"): void {
    for (const credential of this.credentials) {
      if (credential.integrationID === integrationID) credential.active = false;
    }
    this.credentials.push({ id: this.id("cred"), integrationID, label, active: true, value });
  }

  private integrationInfo(row: Record<string, unknown>): Record<string, unknown> {
    return {
      ...row,
      connections: this.credentials
        .filter((credential) => credential.integrationID === row.id)
        .map((credential) => ({
          type: "credential",
          id: credential.id,
          label: credential.label,
          method: (credential.value as { type?: string } | undefined)?.type ?? "key",
        })),
    };
  }

  private integrationRoute(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
  ): Response | undefined {
    const location = { directory: "/work" };
    if (path === "/api/integration" && method === "GET") {
      return Response.json({
        location,
        data: this.integrations.map((row) => this.integrationInfo(row)),
      });
    }
    const match = /^\/api\/integration\/([^/]+)(\/.*)?$/.exec(path);
    if (!match) return undefined;
    const integrationID = decodeURIComponent(match[1]!);
    const rest = match[2] ?? "";
    const row = this.integrations.find((candidate) => candidate.id === integrationID);
    if (!row) {
      return Response.json(
        { _tag: "IntegrationNotFoundError", integrationID, message: "Integration not found" },
        { status: 404 },
      );
    }
    if (rest === "" && method === "GET") {
      return Response.json({ location, data: this.integrationInfo(row) });
    }
    const methods = Array.isArray(row.methods) ? (row.methods as Record<string, unknown>[]) : [];
    const missingField = (form: unknown, answer: unknown) =>
      (Array.isArray(form) ? (form as Record<string, unknown>[]) : []).find(
        (field) =>
          field.required === true &&
          // A conditional field is left to the real server's evaluation.
          field.when === undefined &&
          typeof (answer as Record<string, unknown> | undefined)?.[String(field.key)] !== "string",
      );
    const invalid = (field: Record<string, unknown>) =>
      Response.json(
        {
          _tag: "InvalidRequestError",
          message: `Missing required form field: ${String(field.key)}`,
          kind: "integration_authorization",
        },
        { status: 400 },
      );
    if (rest === "/connect/key" && method === "POST") {
      const keyMethod = methods.find((candidate) => candidate.type === "key");
      if (!keyMethod) return invalid({ key: "key" });
      const missing = missingField(keyMethod.form, body?.answer);
      if (missing) return invalid(missing);
      const answer = body?.answer as Record<string, string> | undefined;
      this.addCredential(
        integrationID,
        { type: "key", key: body!.key, ...(answer ? { metadata: answer } : {}) },
        String(row.name ?? integrationID),
      );
      return new Response(null, { status: 204 });
    }
    if (rest === "/connect/oauth" && method === "POST") {
      const oauth = methods.find(
        (candidate) => candidate.type === "oauth" && candidate.id === body?.methodID,
      );
      if (!oauth) return invalid({ key: "methodID" });
      const missing = missingField(oauth.form, body?.answer);
      if (missing) return invalid(missing);
      const id = this.id("con");
      this.attempts.set(id, {
        id,
        integrationID,
        methodID: String(body!.methodID),
        ...(body?.answer ? { answer: body.answer } : {}),
        mode: this.nextAttempt.mode,
        status: "pending",
      });
      const time = { created: Date.now(), expires: Date.now() + 600_000 };
      return Response.json({ location, data: { attemptID: id, ...this.nextAttempt, time } });
    }
    const attemptMatch = /^\/connect\/oauth\/([^/]+)(\/complete)?$/.exec(rest);
    const attempt = attemptMatch
      ? this.attempts.get(decodeURIComponent(attemptMatch[1]!))
      : undefined;
    if (attemptMatch && !attempt) {
      return Response.json(
        {
          _tag: "IntegrationAttemptNotFoundError",
          integrationID,
          message: "OAuth attempt not found",
        },
        { status: 404 },
      );
    }
    if (attempt && attemptMatch![2] && method === "POST") {
      // An `auto` attempt completes by itself; the real server answers 500 here.
      if (attempt.mode !== "code") return new Response(null, { status: 500 });
      attempt.code = typeof body?.code === "string" ? body.code : undefined;
      return new Response(null, { status: 204 });
    }
    if (attempt && method === "GET") {
      const time = { created: Date.now(), expires: Date.now() + 600_000 };
      return Response.json({
        location,
        data:
          attempt.status === "failed"
            ? { status: "failed", message: "provider said no", time }
            : { status: attempt.status, time },
      });
    }
    if (attempt && method === "DELETE") {
      this.attempts.delete(attempt.id);
      return new Response(null, { status: 204 });
    }
    return undefined;
  }

  private id(prefix: string): string {
    return `${prefix}_${String(++this.counter).padStart(12, "0")}fake`;
  }

  private emit(
    sessionId: string,
    type: string,
    data: Record<string, unknown> = {},
    durable = true,
  ): void {
    const seq = (this.seq.get(sessionId) ?? 0) + 1;
    if (durable) this.seq.set(sessionId, seq);
    const frame = `data: ${JSON.stringify({
      type,
      data: { sessionID: sessionId, ...data },
      ...(durable ? { durable: { aggregateID: sessionId, seq, version: 1 } } : {}),
    })}\n\n`;
    this.broadcast(frame);
  }

  private broadcast(frame: string): void {
    const bytes = new TextEncoder().encode(frame);
    for (const controller of this.events) {
      try {
        controller.enqueue(bytes);
      } catch {
        this.events.delete(controller);
      }
    }
  }

  private drainInbox(session: FakeOpenCode2Session): void {
    for (const item of session.inbox.splice(0)) {
      session.rows.push({
        id: item.id,
        type: item.type === "synthetic" ? "synthetic" : "user",
        text: (item.payload as { text: string }).text,
        metadata: (item.payload as { metadata?: unknown }).metadata,
        // When the input entered the history: what tells a cut run from a resumed one.
        time: { created: Date.now() },
      });
    }
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const text =
      request.method === "GET" || request.method === "DELETE" ? "" : await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    this.calls.push({ method: request.method, path, ...(body ? { body } : {}) });
    this.onRequest?.(request.method, path);
    const ok = (data: unknown) => Response.json({ data });
    const notFound = () =>
      Response.json({ _tag: "SessionNotFoundError", message: "missing" }, { status: 404 });

    // Bare, like the real route.
    if (path === "/api/info") return Response.json({ version: "2.2.6", pid: process.pid });
    if (path === "/api/event") {
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.eventConnections += 1;
          this.events.add(controller);
          controller.enqueue(new TextEncoder().encode(`data: {"type":"server.connected"}\n\n`));
        },
        cancel: () => undefined,
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (path === "/api/mcp") {
      return Response.json({
        location: { directory: "/work" },
        data: [...this.mcp].map(([name, entry]) => ({ name, status: { status: entry.status } })),
      });
    }
    const mcp = /^\/api\/experimental\/mcp\/([^/]+)(?:\/(connect|disconnect))?$/.exec(path);
    if (mcp) {
      const name = decodeURIComponent(mcp[1]!);
      const entry = this.mcp.get(name);
      if (request.method === "PUT") {
        this.mcp.set(name, { config: body!.config, status: this.mcpAddStatus });
        return new Response(null, { status: 204 });
      }
      if (!entry) {
        return Response.json(
          { _tag: "McpServerNotFoundError", server: name, message: "missing" },
          { status: 404 },
        );
      }
      if (request.method === "DELETE") this.mcp.delete(name);
      else entry.status = mcp[2] === "disconnect" ? "disabled" : "connected";
      return new Response(null, { status: 204 });
    }
    if (path === "/api/session" && request.method === "POST") {
      const id = this.id("ses");
      this.sessions.set(id, {
        id,
        rows: [],
        inbox: [],
        running: false,
        model: body?.model,
        ...(body?.permissions ? { rules: body.permissions as unknown[] } : {}),
        ...(body?.metadata ? { metadata: body.metadata as Record<string, unknown> } : {}),
        agent: typeof body?.agent === "string" ? body.agent : "build",
        permissions: [],
        forms: [],
        replies: [],
        info: {
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
      return ok({ id, model: body?.model, metadata: body?.metadata });
    }
    if (path === "/api/session" && request.method === "GET") {
      const archived = url.searchParams.get("archived");
      const parentID = url.searchParams.get("parentID");
      const listed = [...this.sessions.values()]
        .filter((session) => archived !== "false" || !session.archived)
        .filter(
          (session) =>
            parentID === null ||
            (parentID === "null" ? !session.parentID : session.parentID === parentID),
        )
        .reverse()
        .map((session) => this.sessionInfo(session));
      return Response.json({ data: listed, cursor: {} });
    }
    if (path === "/api/model") return Response.json({ location: {}, data: this.models });
    if (path === "/api/model/default") {
      return Response.json({ location: {}, data: this.defaultModel ?? this.models[0] ?? null });
    }
    if (path === "/api/agent") return ok(this.agents);
    // A loaded location lists its plugins (2.2.7+ handlers never wait for them).
    if (path === "/api/plugin") return ok(this.plugins);
    const instructions = path.match(
      /^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/([^/]+)$/,
    );
    if (instructions && request.method === "PUT") {
      const session = this.sessions.get(decodeURIComponent(instructions[1]!));
      if (!session) return new Response(null, { status: 404 });
      session.instructions = {
        ...session.instructions,
        [decodeURIComponent(instructions[2]!)]: (body as { value?: unknown } | undefined)?.value,
      };
      return new Response(null, { status: 204 });
    }
    if (path === "/api/location/reload" && request.method === "POST") {
      return new Response(null, { status: 204 });
    }
    if (path === "/api/command") return Response.json({ location: {}, data: this.commands });
    if (path === "/api/provider") return ok(this.providers);
    const credentialRoute = this.credentialRoute(request.method, path, body);
    if (credentialRoute) return credentialRoute;
    const integrationRoute = this.integrationRoute(request.method, path, body);
    if (integrationRoute) return integrationRoute;
    if (path === "/api/experimental/job" && request.method === "GET") {
      const sessionID = url.searchParams.get("sessionID");
      const kind = url.searchParams.get("kind");
      const descendants = url.searchParams.get("descendants") === "true";
      if (sessionID && !this.sessions.has(sessionID)) return notFound();
      const owns = (id: string): boolean => {
        if (id === sessionID) return true;
        const parent = descendants ? this.sessions.get(id)?.parentID : undefined;
        return parent ? owns(parent) : false;
      };
      const jobs = [...this.backgroundShells, ...this.backgroundJobs].filter(
        (job) => (!kind || job.kind === kind) && (!sessionID || owns(job.sessionID)),
      );
      return ok(jobs);
    }
    const jobCancel = /^\/api\/experimental\/job\/([^/]+)\/cancel$/.exec(path);
    if (jobCancel && request.method === "POST") {
      const jobId = decodeURIComponent(jobCancel[1]!);
      this.jobCancels.push(jobId);
      const shellJob = this.backgroundShells.find(
        (job) => job.id === jobId && job.status === "running",
      );
      if (shellJob) this.finishBackgroundShell(shellJob.shellID, "cancelled", "Cancelled");
      const job = this.backgroundJobs.find(
        (entry) => entry.id === jobId && entry.status === "running",
      );
      if (job?.kind === "subagent") {
        // The job's cancel step interrupts the child, whose cancelled report wakes the parent.
        const child = this.sessions.get(job.childSessionID);
        if (child?.running) this.finishRun(child.id, "interrupted");
        this.reportChild(job.childSessionID, "cancelled", "Subagent cancelled");
      } else if (job) {
        this.finishBackgroundJob(
          jobId,
          "cancelled",
          `Request for ${"path" in job ? job.path : "the script"} was cancelled.`,
        );
      }
      // A finished or unknown job answers 204 too.
      return new Response(null, { status: 204 });
    }
    const shell = /^\/api\/shell\/([^/]+)$/.exec(path);
    if (shell && request.method === "DELETE") {
      const shellId = decodeURIComponent(shell[1]!);
      this.shellRemovals.push(shellId);
      // 2.3.1: removing a running command fails its job, which reports
      // `error` with the error's tag as its whole body.
      if (this.backgroundShells.some((job) => job.shellID === shellId && job.status === "running"))
        this.finishBackgroundShell(shellId, "error", "Shell.NotFoundError");
      return new Response(null, { status: 204 });
    }
    if (path === "/api/session/active") {
      const active: Record<string, unknown> = {};
      for (const session of this.sessions.values()) {
        if (session.running) active[session.id] = { type: "running" };
      }
      return ok(active);
    }
    const match = /^\/api\/session\/([^/]+)(?:\/(.+))?$/.exec(path);
    const session = match ? this.sessions.get(decodeURIComponent(match[1]!)) : undefined;
    if (!match || !session) return notFound();
    const rest = match[2] ?? "";
    const busy = () =>
      Response.json({ _tag: "SessionBusyError", message: "busy" }, { status: 409 });

    if (rest === "" && request.method === "GET") return ok(this.sessionInfo(session));
    if (rest === "" && request.method === "DELETE") {
      this.deletions.push(session.id);
      this.sessions.delete(session.id);
      return new Response(null, { status: 204 });
    }
    if (rest === "" && request.method === "PATCH") {
      if (this.dropNextSessionUpdate) {
        this.dropNextSessionUpdate = false;
        return new Response(null, { status: 204 });
      }
      if (typeof body?.title === "string") session.title = body.title;
      if (typeof body?.archived === "boolean") session.archived = body.archived;
      // Both fields replace what the session held (2.2.6).
      if (body && "permissions" in body) session.rules = (body.permissions as unknown[]) ?? [];
      if (body && "metadata" in body) {
        session.metadata = (body.metadata as Record<string, unknown> | null) ?? undefined;
      }
      return new Response(null, { status: 204 });
    }
    if (rest === "agent") {
      session.agent = String(body!.agent);
      session.rows.push({ id: this.id("msg"), type: "agent-switched", time: { created: 1 } });
      return new Response(null, { status: 204 });
    }
    if (rest === "command") {
      const known = this.commands.some((command) => command.name === body!.name);
      if (!known) {
        return Response.json(
          { _tag: "CommandNotFoundError", command: body!.name, message: "Command not found" },
          { status: 404 },
        );
      }
      // The server expands the template into an ordinary prompt with no metadata.
      const item: Row = {
        id: this.id("msg"),
        type: "user",
        payload: { text: `TEMPLATE(${String(body!.name)}):${String(body!.text)}` },
        delivery: body!.delivery,
      };
      if (session.running) session.inbox.push(item);
      else {
        session.running = true;
        session.busy = { ...session.busy, busy: Date.now() };
        this.drainOne(session, item);
      }
      return new Response(null, { status: 204 });
    }
    if (rest === "compact") {
      const item = { id: this.id("msg"), type: "compaction", payload: {}, delivery: "queue" };
      session.rows.push({ id: item.id, type: "compaction", time: { created: 1 } });
      return ok(item);
    }
    if (rest === "revert/stage") {
      if (session.running) return busy();
      const target = session.rows.find((row) => row.id === body!.messageID);
      if (!target) {
        return Response.json({ _tag: "MessageNotFoundError", message: "no" }, { status: 404 });
      }
      session.revert = { messageID: target.id };
      return ok({ messageID: target.id, files: [] });
    }
    if (rest === "revert" && request.method === "DELETE") {
      if (session.running) return busy();
      session.revert = undefined;
      return new Response(null, { status: 204 });
    }
    if (rest === "fork") {
      const before = body?.before as string | undefined;
      const cut = before ? session.rows.findIndex((row) => row.id === before) : -1;
      const id = this.id("ses");
      this.sessions.set(id, {
        id,
        rows: (cut >= 0 ? session.rows.slice(0, cut) : [...session.rows]).map((row, index) => ({
          ...row,
          id: `${row.id}_${index + 1}`,
        })),
        inbox: [],
        running: false,
        model: session.model,
        agent: session.agent,
        title: `${session.title ?? "Untitled"} (fork #1)`,
        parentID: undefined,
        // A fork copies its parent's rules and metadata, like any child (2.2.6).
        ...(session.rules ? { rules: [...session.rules] } : {}),
        ...(session.metadata ? { metadata: { ...session.metadata } } : {}),
        info: {
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        permissions: [],
        forms: [],
        replies: [],
      });
      return ok(this.sessionInfo(this.sessions.get(id)!));
    }

    if (rest === "synthetic") {
      // 2.6.6 with `resume: false`: never starts a run; delivered at the next
      // step boundary, or with whatever run comes next.
      const { id: itemId, delivery, resume: _resume, ...payload } = body!;
      session.inbox.push({
        id: String(itemId),
        type: "synthetic",
        payload,
        delivery,
        heldBehindCard: true,
      });
      return new Response(null, { status: 204 });
    }
    if (rest === "prompt") {
      const failure = this.failNextPrompt;
      this.failNextPrompt = undefined;
      if (failure === "network") return new Response(null, { status: 502 });
      if (failure)
        return Response.json(failure.body ?? { _tag: "Refused" }, { status: failure.status });
      const existing = [...session.rows, ...session.inbox].find((row) => row.id === body!.id);
      if (existing) {
        const payload = existing.payload ?? { text: existing.text, metadata: existing.metadata };
        return ok({ id: existing.id, type: "user", payload, delivery: body!.delivery });
      }
      const item: Row = {
        id: String(body!.id),
        type: "user",
        payload: {
          text: body!.text,
          metadata: body!.metadata,
          ...(body!.files ? { files: body!.files } : {}),
        },
        delivery: body!.delivery,
      };
      // A prompt commits a staged revert: everything from its boundary on goes.
      if (session.revert) {
        const cut = session.rows.findIndex((row) => row.id === session.revert!.messageID);
        if (cut >= 0) session.rows.splice(cut);
        session.revert = undefined;
      }
      if (session.running) {
        // Steer delivers at the next step boundary; queue waits for the run's end.
        // A run parked on a card reaches no boundary, so its steer waits in the
        // inbox until {@link stepBoundary} (2.2.6, `opencode2-steer-cards.live.test.ts`).
        if (body!.delivery !== "steer") session.inbox.push(item);
        else if (this.hasParkedCard(session)) session.inbox.push({ ...item, heldBehindCard: true });
        else this.drainOne(session, item);
      } else {
        // Both deliveries wake an idle session (2.2.6); a steer a stop left
        // held is delivered first.
        session.running = true;
        session.busy = { ...session.busy, busy: Date.now() };
        for (const held of this.takeHeldSteers(session)) this.drainOne(session, held);
        this.drainOne(session, item);
        this.emit(session.id, "session.execution.started");
        this.onRunStarted?.(session.id, String((item.payload as { text?: unknown }).text ?? ""));
      }
      if (this.loseNextPromptAck) {
        this.loseNextPromptAck = false;
        return new Response(null, { status: 502 });
      }
      return ok({ id: item.id, type: "user", payload: item.payload, delivery: item.delivery });
    }
    if (rest === "message") {
      const rawCursor = url.searchParams.get("cursor");
      // Like 2.2.6: a cursor carries its own order and refuses an explicit one.
      if (rawCursor && url.searchParams.has("order")) {
        return Response.json({ _tag: "InvalidCursorError", message: "order" }, { status: 400 });
      }
      const cursor = rawCursor
        ? (JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8")) as {
            id: string;
            order: "asc" | "desc";
          })
        : undefined;
      const order = cursor?.order ?? url.searchParams.get("order") ?? "desc";
      const limit = Number(url.searchParams.get("limit") ?? 50);
      // 2.2.6 refuses a page larger than 200 rows.
      if (limit > 200) {
        return Response.json(
          { _tag: "InvalidRequestError", message: "Expected a value less than or equal to 200" },
          { status: 400 },
        );
      }
      const type = url.searchParams.get("type");
      let rows = type ? session.rows.filter((row) => row.type === type) : [...session.rows];
      if (order === "desc") rows.reverse();
      if (cursor) {
        const anchor = rows.findIndex((row) => row.id === cursor.id);
        // A vanished anchor answers an empty page, as the real store does.
        rows = anchor < 0 ? [] : rows.slice(anchor + 1);
      }
      rows = rows.slice(0, limit);
      const encode = (id: string) =>
        Buffer.from(JSON.stringify({ id, order, direction: "next" })).toString("base64url");
      return Response.json({
        data: rows,
        cursor: rows.length > 0 ? { next: encode(rows.at(-1)!.id) } : {},
      });
    }
    const messageRead = /^message\/([^/]+)$/.exec(rest);
    if (messageRead) {
      const row = session.rows.find((candidate) => candidate.id === messageRead[1]);
      return row ? ok(row) : Response.json({ _tag: "NotFound", message: "row" }, { status: 404 });
    }
    const formReply = /^form\/([^/]+)\/reply$/.exec(rest);
    if (formReply) {
      const failure = this.failNextFormReply;
      this.failNextFormReply = undefined;
      if (failure)
        return Response.json(failure.body ?? { _tag: "Refused" }, { status: failure.status });
      if (!session.forms.some((f) => f.id === formReply[1])) {
        return Response.json({ _tag: "Form.NotFoundError", message: "form" }, { status: 404 });
      }
      session.forms = session.forms.filter((f) => f.id !== formReply[1]);
      session.replies.push({ kind: "form", id: formReply[1]!, answer: body!.answer });
      return new Response(null, { status: 204 });
    }
    if (rest === "inbox") return ok(session.inbox);
    const inboxItem = /^inbox\/([^/]+)$/.exec(rest);
    if (inboxItem && request.method === "DELETE") {
      const failure = this.failNextWithdraw;
      this.failNextWithdraw = undefined;
      if (failure) return Response.json({ _tag: "Refused" }, { status: failure });
      const at = session.inbox.findIndex((item) => item.id === inboxItem[1]);
      if (at < 0) return Response.json({ _tag: "NotFound", message: "input" }, { status: 404 });
      session.inbox.splice(at, 1);
      this.withdrawals.push({ sessionId: session.id, inputId: inboxItem[1]! });
      return new Response(null, { status: 204 });
    }
    if (rest === "model") {
      session.model = body!.model;
      return new Response(null, { status: 204 });
    }
    if (rest === "interrupt") {
      this.interrupts.push(session.id);
      const interrupted = session.running;
      // A stop leaves a steer held behind a card in the inbox (to-do 8100 (retired)).
      const held = this.takeHeldSteers(session);
      if (interrupted) this.finishRun(session.id, "interrupted");
      session.inbox.push(...held);
      // 2.3.0: a stopped child reports `cancelled` to its parent and wakes it.
      if (interrupted && session.parentID)
        this.reportChild(session.id, "cancelled", "Subagent cancelled");
      // Bare, like the real route.
      return Response.json({ interrupted });
    }
    if (rest === "permission") return ok(session.permissions);
    if (rest === "form") return ok(session.forms);
    const permissionReply = /^permission\/([^/]+)\/reply$/.exec(rest);
    if (permissionReply) {
      if (!session.permissions.some((p) => p.id === permissionReply[1])) {
        return Response.json({ _tag: "PermissionNotFoundError", message: "x" }, { status: 404 });
      }
      session.permissions = session.permissions.filter((p) => p.id !== permissionReply[1]);
      session.replies.push({
        kind: "permission",
        id: permissionReply[1]!,
        decision: String(body!.decision),
      });
      // 2.5.0 (anomalyco/opencode#68079): declining ends the run as a user
      // stop, and a steer held behind the card stays in the inbox, as a stop
      // leaves it.
      if (body!.decision === "reject" && session.running) {
        const held = this.takeHeldSteers(session);
        this.finishRun(session.id, "interrupted");
        session.inbox.push(...held);
      }
      return new Response(null, { status: 204 });
    }
    const form = /^form\/([^/]+)$/.exec(rest);
    if (form && request.method === "DELETE") {
      const failure = this.failNextFormReject;
      this.failNextFormReject = undefined;
      if (failure)
        return Response.json(failure.body ?? { _tag: "Refused" }, { status: failure.status });
      session.forms = session.forms.filter((f) => f.id !== form[1]);
      session.replies.push({ kind: "form", id: form[1]!, decision: "rejected" });
      return new Response(null, { status: 204 });
    }
    return Response.json({ _tag: "NotFound", message: rest }, { status: 404 });
  }

  private sessionInfo(session: FakeOpenCode2Session): Record<string, unknown> {
    return {
      id: session.id,
      projectID: "project",
      ...(session.model ? { model: session.model } : {}),
      ...(session.agent ? { agent: session.agent } : {}),
      ...(session.title ? { title: session.title } : {}),
      ...(session.parentID ? { parentID: session.parentID } : {}),
      ...(session.revert ? { revert: session.revert } : {}),
      cost: 0,
      ...session.info,
      ...(session.metadata ? { metadata: session.metadata } : {}),
      ...(session.rules ? { permissions: session.rules } : {}),
      time: {
        created: 1_700_000_000_000,
        updated: 1_700_000_001_000,
        ...session.busy,
        ...(session.archived ? { archived: 1 } : {}),
      },
      location: { directory: "/work" },
    };
  }

  private credentialRoute(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
  ): Response | undefined {
    if (path === "/api/credential" && method === "GET") {
      return Response.json({ data: this.credentials });
    }
    if (path === "/api/credential" && method === "POST") {
      const integrationID = String(body!.integrationID);
      if (body!.activate !== false) {
        for (const credential of this.credentials) {
          if (credential.integrationID === integrationID) credential.active = false;
        }
      }
      const entry = {
        id: this.id("cred"),
        integrationID,
        label: String(body!.label ?? "default"),
        active: body!.activate !== false,
        value: body!.value,
      };
      this.credentials.push(entry);
      return Response.json({ data: entry });
    }
    const remove = /^\/api\/credential\/([^/]+)$/.exec(path);
    if (remove && method === "DELETE") {
      const index = this.credentials.findIndex((credential) => credential.id === remove[1]);
      if (index >= 0) this.credentials.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    return undefined;
  }

  private hasParkedCard(session: FakeOpenCode2Session): boolean {
    return (
      session.permissions.some((p) => p.sessionID === session.id) ||
      session.forms.some((f) => f.sessionID === session.id)
    );
  }

  private takeHeldSteers(session: FakeOpenCode2Session): Row[] {
    const held = session.inbox.filter((item) => item.heldBehindCard === true);
    if (held.length > 0) session.inbox = session.inbox.filter((item) => !item.heldBehindCard);
    return held;
  }

  private drainOne(session: FakeOpenCode2Session, item: Row): void {
    session.rows.push({
      id: item.id,
      type: item.type === "synthetic" ? "synthetic" : "user",
      text: (item.payload as { text: string }).text,
      metadata: (item.payload as { metadata?: unknown }).metadata,
      // When the input entered the history: what tells a cut run from a resumed one.
      time: { created: Date.now() },
    });
  }
}
