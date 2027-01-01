import { describe, expect, test } from "bun:test";
import { READ_LIMIT_FIELD } from "./forgiving-input.js";
import { rpc, useControlMcpServerHarness } from "./server-test-support.js";
import { coordinatorRoleCapabilities } from "./tools.js";

/** What a coordinator's tools accept, lower and refuse (`forgiving-input.ts`). */
describe("slightly wrong arguments of a coordinator's tools", () => {
  const harness = useControlMcpServerHarness();

  async function call(name: string, args: Record<string, unknown>) {
    const { url, token } = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
    const { body } = await rpc(url, token, "tools/call", { name, arguments: args });
    const content = (body.result as { content?: Array<{ text?: string }> } | undefined)?.content;
    return {
      isError: body.result?.isError === true,
      value: body.result?.structuredContent,
      text: content?.[0]?.text ?? "",
      error: body.error?.message ?? "",
    };
  }
  const ran = (command: string) =>
    harness.invocations.filter((entry) => entry.command === command).map((entry) => entry.args);

  test("a read takes a request ID it has no use for", async () => {
    harness.overrides.set("get_coordinator_worker_changes", () => ({ files: [] }));
    const plain = await call("get_worker_changes", { environmentId: "env-1" });
    const withId = await call("get_worker_changes", {
      environmentId: "env-1",
      requestId: "read-changes-1",
    });
    expect(plain.isError).toBe(false);
    expect(withId).toEqual(plain);
  });

  test("a limit above the maximum is lowered, and the answer says so", async () => {
    harness.overrides.set("get_coordinator_worker_changes", () => ({ files: [] }));
    const read = await call("get_worker_changes", {
      environmentId: "env-1",
      maxDiffBytes: 9_000_000,
      maxFiles: 10,
    });
    expect(read.isError).toBe(false);
    const note = "maxDiffBytes was lowered from 9000000 to 262144, the most this tool allows.";
    expect(read.value?.inputNotes).toEqual([note]);
    // A client that reads only the text is told as well.
    expect(read.text).toContain(note);
    expect(JSON.stringify(ran("get_coordinator_worker_changes"))).toContain(
      '"maxDiffBytes":262144',
    );
  });

  test("a limit of the wrong kind or below the minimum is still refused", async () => {
    for (const maxDiffBytes of ["9000000", -1]) {
      const read = await call("get_worker_changes", { environmentId: "env-1", maxDiffBytes });
      expect(read.isError || read.error !== "").toBe(true);
      expect(read.text + read.error).toContain("maxDiffBytes");
    }
  });

  test("a misspelt field is refused by name, with the fields there are", async () => {
    const read = await call("get_worker_changes", {
      environmentId: "env-1",
      requestId: "read-changes-1",
      maxDifBytes: 10,
    });
    const said = read.text + read.error;
    expect(read.isError || read.error !== "").toBe(true);
    expect(said).toContain("maxDifBytes");
    expect(said).toContain("Not a field of this tool. It takes");
    expect(said).toContain("maxDiffBytes");
    expect(said).not.toContain("requestId");
    expect(ran("get_coordinator_worker_changes")).toEqual([]);
  });

  test("a read that drops unknown fields names the one it ignored", async () => {
    harness.overrides.set("read_github_api", () => ({ status: 200, data: {}, truncated: false }));
    const read = await call("github_read", {
      kind: "api",
      path: "/user",
      pth: "/users",
      limit: 1_000,
      requestId: "read-1",
    });
    expect(read.isError).toBe(false);
    expect(read.value?.inputNotes).toEqual([
      "limit was lowered from 1000 to 100, the most this tool allows.",
      expect.stringMatching(/^Ignored "pth": not a field of this tool\. It takes .*\bpath\b/),
    ]);
  });

  test("every bounded number of a reading tool is a limit, an offset or an id", async () => {
    const { url, token } = harness.coordinatorCredential(coordinatorRoleCapabilities("main"));
    const { body } = await rpc(url, token, "tools/list", {});
    const tools = (body.result?.tools ?? []) as Array<{
      name: string;
      annotations?: Record<string, boolean>;
      inputSchema?: { properties?: Record<string, { maximum?: number }> };
    }>;
    const limits = new Set<string>();
    const others = new Set<string>();
    for (const tool of tools.filter((entry) => entry.annotations?.readOnlyHint)) {
      for (const [field, property] of Object.entries(tool.inputSchema?.properties ?? {})) {
        if (typeof property.maximum !== "number") continue;
        (READ_LIMIT_FIELD.test(field) ? limits : others).add(field);
      }
    }
    // A new limit under another name must be added to READ_LIMIT_FIELD.
    expect([...others].sort()).toEqual(["actionsRun", "number", "offset"]);
    expect(limits).toContain("limit");
    expect(limits).toContain("maxDiffBytes");
  });
});
