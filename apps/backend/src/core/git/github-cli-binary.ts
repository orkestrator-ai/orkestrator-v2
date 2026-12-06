/**
 * Which `gh` the backend runs on its own host.
 *
 * Orkestrator installs a pinned, checksum-verified `gh` with the agent CLIs,
 * and its terminals and agents find that copy first on PATH. The backend's own
 * GitHub calls use it too; both share gh's configuration and login. Without
 * one (Windows, or a toolchain that failed to install), `gh` is looked up on
 * PATH.
 *
 * Kept free of imports so any module can resolve it without a cycle.
 */

/**
 * One backend's `gh`: the pinned copy from its toolchain, or the newest
 * release under its data directory when the gh channel follows upstream.
 * Held on `BackendRuntime.gitHubCli`, so two backends in one process never
 * run each other's binary (docs/architecture/backend-runtime.md).
 */
export class GitHubCliSelection {
  private resolvePinned: () => string | undefined = () => undefined;
  private override: { executable: string | undefined } | null = null;

  /** Records how to resolve the pin, whose activation can be withdrawn while running. */
  pin(executable: string | undefined | (() => string | undefined)): void {
    this.resolvePinned = typeof executable === "function" ? executable : () => executable;
    this.usePinned();
  }

  /** The toolchain's pinned `gh`; undefined when the toolchain has none. */
  get pinned(): string | undefined {
    return this.resolvePinned();
  }

  /** Switch to a downloaded release or a PATH override. */
  select(executable: string | undefined): void {
    this.override = { executable };
  }

  usePinned(): void {
    this.override = null;
  }

  /** The managed `gh` in use; undefined when `gh` comes from PATH. */
  managed(): string | undefined {
    return this.override ? this.override.executable : this.pinned;
  }
}

/**
 * The `gh` to run on the backend host. Absent a selection (a fixture with no
 * runtime), `gh` comes from PATH, as `gitHubCliEnv` without a source uses the
 * host login.
 */
export function gitHubCli(selection: GitHubCliSelection | undefined): string {
  return selection?.managed() ?? "gh";
}
