/**
 * Terminal size ownership through the real resize commands
 * (`terminals/size-ownership.ts`): one PTY shown by a wide desktop and a narrow
 * phone, where only the client that last interacted sets the PTY's size.
 */
import { describe, expect, test } from "bun:test";
import { createCommandFixtures } from "./command-fixtures";

const {
  RUNNING_CONTAINER_DOCKER_SCRIPT,
  createCommandRegistry,
  createContext,
  createEnvironment,
  createTempDir,
  ptyProcesses,
  ptySpawn,
  terminalSessionResult,
  withFakeDocker,
} = await createCommandFixtures();

const { beginSetupPreparationSession, failEnvironmentSetup, spawnSetupTerminal } =
  await import("../src/core/commands/environment");

/** A session as a window has it before it asks for the shell. */
async function createLocalTerminal() {
  const worktreePath = await createTempDir("ork-terminal-size-ownership-");
  const environment = createEnvironment({ worktreePath });
  const { context } = createContext(environment);
  const commands = createCommandRegistry();
  const sessionId = terminalSessionResult(
    await commands.get("create_local_terminal_session")?.(
      { environmentId: environment.id, terminalKey: "tab-1", cols: 80, rows: 24 },
      context,
    ),
  ).sessionId;
  const run = (command: string, args: Record<string, unknown> = {}) =>
    commands.get(command)?.({ sessionId, ...args }, context);
  const start = async () => {
    await run("start_local_terminal_session");
    return ptyProcesses.at(-1)!;
  };
  return { context, commands, sessionId, run, start };
}

async function startLocalTerminal() {
  const { start, ...terminal } = await createLocalTerminal();
  return { ...terminal, pty: await start() };
}

/** The dimensions the last shell was started with. */
function spawnedSize() {
  const options = ptySpawn.mock.calls.at(-1)?.[2];
  return { cols: options?.cols, rows: options?.rows };
}

describe("terminal size ownership commands", () => {
  test("a passive update from another client leaves the owner's size alone", async () => {
    const { pty, run } = await startLocalTerminal();

    expect(run("local_terminal_resize", { cols: 200, rows: 50, clientId: "desktop" })).toEqual({
      delivered: true,
      applied: true,
      owned: true,
    });
    // The phone opens the same terminal and fits it to its narrow screen.
    expect(run("local_terminal_resize", { cols: 40, rows: 30, clientId: "phone" })).toEqual({
      delivered: true,
      applied: false,
      owned: false,
    });
    expect(pty.resize).toHaveBeenCalledTimes(1);
    expect(pty.resize).toHaveBeenLastCalledWith(200, 50);
  });

  test("a claim takes the size, and the previous owner's updates then stop applying", async () => {
    const { pty, run } = await startLocalTerminal();
    run("local_terminal_resize", { cols: 200, rows: 50, clientId: "desktop" });

    expect(run("claim_terminal_size", { cols: 40, rows: 30, clientId: "phone" })).toEqual({
      delivered: true,
      applied: true,
      owned: true,
    });
    expect(pty.resize).toHaveBeenLastCalledWith(40, 30);
    expect(
      run("local_terminal_resize", { cols: 210, rows: 50, clientId: "desktop" }),
    ).toMatchObject({ applied: false });
    expect(pty.resize).toHaveBeenLastCalledWith(40, 30);

    // Typing on the desktop claims it back.
    expect(run("claim_terminal_size", { cols: 200, rows: 50, clientId: "desktop" })).toEqual({
      delivered: true,
      applied: true,
      owned: true,
    });
    expect(pty.resize).toHaveBeenLastCalledWith(200, 50);
  });

  test("the owner repeating its claim at the same size does not resize the PTY again", async () => {
    const { pty, run } = await startLocalTerminal();
    run("claim_terminal_size", { cols: 120, rows: 40, clientId: "desktop" });
    run("claim_terminal_size", { cols: 120, rows: 40, clientId: "desktop" });
    run("claim_terminal_size", { cols: 120, rows: 40, clientId: "desktop" });
    expect(pty.resize).toHaveBeenCalledTimes(1);
  });

  test("a failed claim preserves the previous owner and retries the PTY at the same size", async () => {
    const { pty, run, sessionId, context } = await startLocalTerminal();
    run("claim_terminal_size", { cols: 200, rows: 50, clientId: "desktop" });
    pty.resize.mockImplementationOnce(() => {
      throw new Error("PTY resize failed");
    });

    const claim = () => run("claim_terminal_size", { cols: 40, rows: 30, clientId: "phone" });
    expect(claim).toThrow("PTY resize failed");
    expect(context.runtime.terminals.sizeOwnership.isOwner(sessionId, "desktop")).toBe(true);
    expect(claim()).toMatchObject({ applied: true, owned: true });
    expect(pty.resize.mock.calls).toEqual([
      [200, 50],
      [40, 30],
      [40, 30],
    ]);
  });

  test("releasing hands the size to the next client that resizes", async () => {
    const { pty, run } = await startLocalTerminal();
    run("claim_terminal_size", { cols: 40, rows: 30, clientId: "phone" });

    expect(run("release_terminal_size", { clientId: "desktop" })).toEqual({ released: 0 });
    expect(run("release_terminal_size", { clientId: "phone" })).toEqual({ released: 1 });
    expect(
      run("local_terminal_resize", { cols: 200, rows: 50, clientId: "desktop" }),
    ).toMatchObject({ applied: true, owned: true });
    expect(pty.resize).toHaveBeenLastCalledWith(200, 50);
  });

  test("an older client applies only while nobody owns the size", async () => {
    const { pty, run } = await startLocalTerminal();
    expect(run("local_terminal_resize", { cols: 100, rows: 30 })).toEqual({
      delivered: true,
      applied: true,
      owned: false,
    });
    run("claim_terminal_size", { cols: 200, rows: 50, clientId: "desktop" });
    expect(run("local_terminal_resize", { cols: 100, rows: 30 })).toMatchObject({
      applied: false,
    });
    // A malformed id reads as no id rather than refusing the call.
    expect(
      run("local_terminal_resize", { cols: 100, rows: 30, clientId: "not a valid id" }),
    ).toMatchObject({ delivered: true, applied: false });
    expect(pty.resize).toHaveBeenLastCalledWith(200, 50);
  });

  test("a container terminal resize follows the same owner", async () => {
    const { run, sessionId, context } = await startLocalTerminal();
    run("claim_terminal_size", { cols: 200, rows: 50, clientId: "desktop" });
    // `terminal_resize` and `local_terminal_resize` share the session's owner.
    expect(run("terminal_resize", { cols: 40, rows: 30, clientId: "phone" })).toMatchObject({
      applied: false,
    });
    expect(context.runtime.terminals.sizeOwnership.isOwner(sessionId, "desktop")).toBe(true);
  });

  test("a gone session answers not delivered and keeps no owner", async () => {
    const { commands, context } = await startLocalTerminal();
    expect(
      commands.get("claim_terminal_size")?.(
        { sessionId: "missing-session", cols: 80, rows: 24, clientId: "desktop" },
        context,
      ),
    ).toEqual({ delivered: false });
    expect(context.runtime.terminals.sizeOwnership.ownedSessionCount()).toBe(0);
  });

  test("a replacement PTY starts unowned", async () => {
    const { pty, run, sessionId, context } = await startLocalTerminal();
    run("claim_terminal_size", { cols: 200, rows: 50, clientId: "desktop" });
    pty.emitExit({ exitCode: 0 });
    expect(context.runtime.terminals.sizeOwnership.isOwner(sessionId, "desktop")).toBe(false);
  });
});

describe("a size that arrives before the shell has started", () => {
  const APPLIED = { delivered: true, applied: true, owned: true };
  const REFUSED = { delivered: true, applied: false, owned: false };

  test("is the size the shell and its history start with", async () => {
    const { context, sessionId, run, start } = await createLocalTerminal();

    expect(run("local_terminal_resize", { cols: 120, rows: 38, clientId: "desktop" })).toEqual(
      APPLIED,
    );
    const pty = await start();

    expect(spawnedSize()).toEqual({ cols: 120, rows: 38 });
    expect(await context.runtime.terminals.history.stateSnapshot(sessionId)).toMatchObject({
      cols: 120,
      rows: 38,
    });
    // The window sends its size again once connected: the PTY already has it.
    expect(run("local_terminal_resize", { cols: 120, rows: 38, clientId: "desktop" })).toEqual(
      APPLIED,
    );
    expect(pty.resize).not.toHaveBeenCalled();
    // A later resize reaches the running PTY as always.
    run("local_terminal_resize", { cols: 100, rows: 30, clientId: "desktop" });
    expect(pty.resize.mock.calls).toEqual([[100, 30]]);
  });

  test("counts while the start is under way, and the latest one wins", async () => {
    const { run, start } = await createLocalTerminal();
    run("local_terminal_resize", { cols: 120, rows: 38, clientId: "desktop" });
    run("local_terminal_resize", { cols: 110, rows: 36, clientId: "desktop" });
    const spawnsBefore = ptySpawn.mock.calls.length;
    const started = start();
    expect(ptySpawn.mock.calls.length).toBe(spawnsBefore);
    run("claim_terminal_size", { cols: 140, rows: 45, clientId: "desktop" });
    await started;
    expect(spawnedSize()).toEqual({ cols: 140, rows: 45 });
  });

  test("follows the size owner: passive updates are refused, a claim takes over", async () => {
    const { context, sessionId, run, start } = await createLocalTerminal();
    run("local_terminal_resize", { cols: 200, rows: 50, clientId: "desktop" });
    expect(run("local_terminal_resize", { cols: 40, rows: 30, clientId: "phone" })).toEqual(
      REFUSED,
    );
    // An older client sends no id and may only set a size nobody owns.
    expect(run("local_terminal_resize", { cols: 90, rows: 20 })).toEqual(REFUSED);
    const pty = await start();
    expect(spawnedSize()).toEqual({ cols: 200, rows: 50 });
    // The owner from before the start still owns the running terminal.
    expect(run("local_terminal_resize", { cols: 40, rows: 30, clientId: "phone" })).toEqual(
      REFUSED,
    );
    expect(pty.resize).not.toHaveBeenCalled();
    expect(context.runtime.terminals.sizeOwnership.isOwner(sessionId, "desktop")).toBe(true);

    const claimed = await createLocalTerminal();
    claimed.run("local_terminal_resize", { cols: 200, rows: 50, clientId: "desktop" });
    claimed.run("claim_terminal_size", { cols: 40, rows: 30, clientId: "phone" });
    claimed.run("local_terminal_resize", { cols: 210, rows: 50, clientId: "desktop" });
    await claimed.start();
    expect(spawnedSize()).toEqual({ cols: 40, rows: 30 });
  });

  test("survives a start that failed, and is not reused by the shell after the next", async () => {
    const { run, start } = await createLocalTerminal();
    run("local_terminal_resize", { cols: 120, rows: 38, clientId: "desktop" });
    ptySpawn.mockImplementationOnce(() => {
      throw new Error("spawn failed");
    });
    await expect(start()).rejects.toThrow("spawn failed");
    const pty = await start();
    expect(spawnedSize()).toEqual({ cols: 120, rows: 38 });

    // The tab's shell ends; a size sent before its replacement counts for that.
    pty.emitExit({ exitCode: 0 });
    run("local_terminal_resize", { cols: 70, rows: 20, clientId: "phone" });
    const replacement = await start();
    expect(spawnedSize()).toEqual({ cols: 70, rows: 20 });
    replacement.emitExit({ exitCode: 0 });
    await start();
    expect(spawnedSize()).toEqual({ cols: 80, rows: 24 });
  });

  test("is forgotten when the session is closed before it starts", async () => {
    const { context, sessionId, run } = await createLocalTerminal();
    run("local_terminal_resize", { cols: 120, rows: 38, clientId: "desktop" });
    run("close_local_terminal_session");
    expect(context.runtime.terminals.startSize(sessionId)).toBeUndefined();
    expect(run("local_terminal_resize", { cols: 120, rows: 38, clientId: "desktop" })).toEqual({
      delivered: false,
    });
  });

  test("applies to a container terminal", async () => {
    await withFakeDocker(RUNNING_CONTAINER_DOCKER_SCRIPT, async () => {
      const { context } = createContext(createEnvironment());
      const commands = createCommandRegistry();
      const { sessionId } = terminalSessionResult(
        await commands.get("create_terminal_session")?.(
          { containerId: "container-early-size", cols: 80, rows: 24 },
          context,
        ),
      );
      expect(
        commands.get("terminal_resize")?.(
          { sessionId, cols: 120, rows: 38, clientId: "desktop" },
          context,
        ),
      ).toEqual(APPLIED);
      await commands.get("start_terminal_session")?.({ sessionId }, context);
      expect(ptySpawn.mock.calls.at(-1)?.[0]).toBe("docker");
      expect(spawnedSize()).toEqual({ cols: 120, rows: 38 });
    });
  });

  test("applies to a legacy container terminal known only by its container id", async () => {
    await withFakeDocker(RUNNING_CONTAINER_DOCKER_SCRIPT, async () => {
      const containerId = "0123456789ab";
      const { context } = createContext(
        createEnvironment({
          environmentType: "containerized",
          containerId: containerId.padEnd(64, "c"),
          worktreePath: undefined,
        }),
      );
      const commands = createCommandRegistry();
      const run = (command: string, args: Record<string, unknown> = {}) =>
        commands.get(command)?.({ sessionId: containerId, ...args }, context);

      expect(await run("terminal_resize", { cols: 120, rows: 38, clientId: "desktop" })).toEqual(
        APPLIED,
      );
      expect(await run("terminal_resize", { cols: 40, rows: 30, clientId: "phone" })).toEqual(
        REFUSED,
      );
      await run("start_terminal_session");
      expect(ptySpawn.mock.calls.at(-1)?.[1]).toContain(containerId);
      expect(spawnedSize()).toEqual({ cols: 120, rows: 38 });

      // A container no environment has is still an unknown session.
      const unknown = { sessionId: "ba9876543210", cols: 120, rows: 38, clientId: "desktop" };
      expect(await run("terminal_resize", unknown)).toEqual({ delivered: false });
      expect(await run("claim_terminal_size", unknown)).toEqual({ delivered: false });
      expect(context.runtime.terminals.startSize(unknown.sessionId)).toBeUndefined();
    });
  });

  describe("in a setup attempt that failed before its shell ran", () => {
    /** The desktop sized the first attempt, whose preparation then failed. */
    async function failedPreparation() {
      const environment = createEnvironment({
        worktreePath: await createTempDir("ork-setup-terminal-retry-size-"),
      });
      const { context } = createContext(environment);
      const commands = createCommandRegistry();
      const sessionId = beginSetupPreparationSession(environment, context);
      const resize = (cols: number, rows: number, clientId: string) =>
        commands.get("local_terminal_resize")?.({ sessionId, cols, rows, clientId }, context);
      expect(resize(200, 50, "desktop")).toEqual(APPLIED);
      const spawns = ptySpawn.mock.calls.length;
      await failEnvironmentSetup(environment.id, new Error("clone failed"), context);
      expect(ptySpawn.mock.calls.length).toBe(spawns);
      const spawn = async (continuesPreparationSession: boolean) => {
        const setup = await spawnSetupTerminal(environment, ["true"], context, {
          continuesPreparationSession,
        });
        void setup.completion.catch(() => undefined);
      };
      return { context, environment, sessionId, resize, spawn };
    }

    test("does not own the size of the next attempt", async () => {
      const { context, environment, sessionId, resize, spawn } = await failedPreparation();
      beginSetupPreparationSession(environment, context);
      expect(resize(40, 30, "phone")).toEqual(APPLIED);
      await spawn(true);
      expect(spawnedSize()).toEqual({ cols: 40, rows: 30 });
      // Continuing the same preparation keeps the owner it has by then.
      expect(context.runtime.terminals.sizeOwnership.isOwner(sessionId, "phone")).toBe(true);
    });

    test("does not own the size of a next attempt without preparation", async () => {
      const { context, sessionId, resize, spawn } = await failedPreparation();
      await spawn(false);
      expect(context.runtime.terminals.sizeOwnership.isOwner(sessionId, "desktop")).toBe(false);
      expect(resize(40, 30, "phone")).toEqual(APPLIED);
      expect(ptyProcesses.at(-1)!.resize).toHaveBeenLastCalledWith(40, 30);
    });

    test("leaves its size to the next attempt until a window sends another", async () => {
      const { context, environment, spawn } = await failedPreparation();
      beginSetupPreparationSession(environment, context);
      await spawn(true);
      expect(spawnedSize()).toEqual({ cols: 200, rows: 50 });
    });
  });

  test("applies to a setup terminal shown while its workspace is prepared", async () => {
    const environment = createEnvironment({
      worktreePath: await createTempDir("ork-setup-terminal-size-"),
    });
    const { context } = createContext(environment);
    const commands = createCommandRegistry();
    const sessionId = beginSetupPreparationSession(environment, context);
    expect(
      commands.get("local_terminal_resize")?.(
        { sessionId, cols: 120, rows: 38, clientId: "desktop" },
        context,
      ),
    ).toEqual(APPLIED);
    const setup = await spawnSetupTerminal(environment, ["true"], context, {
      continuesPreparationSession: true,
    });
    void setup.completion.catch(() => undefined);
    expect(spawnedSize()).toEqual({ cols: 120, rows: 38 });
  });
});
