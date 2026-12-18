import type { NodeDiagnostics } from "@orkestrator/protocol/contract/domains/nodes";
import path from "node:path";
import { runCommand } from "../shell.js";

// Coalesce simultaneous reads. Only the fixed projections below can leave
// this process. In particular, never forward stderr or Tailscale's peer list.
type Portable = NonNullable<NodeDiagnostics["portable"]>;
let inFlight: Promise<Portable> | undefined;

export function portableDiagnostics(): Promise<Portable> {
  return (inFlight ??= probePortable(process.env, runCommand).finally(() => {
    inFlight = undefined;
  }));
}

export async function probePortable(
  env: NodeJS.ProcessEnv,
  run: typeof runCommand,
): Promise<Portable> {
  async function probe<T>(command: string, args: string[], project: (output: string) => T) {
    try {
      const { stdout } = await run(command, args, {
        timeoutMs: 3000,
        maxOutputBytes: 64 * 1024,
        maxStderrBytes: 4096,
      });
      return project(stdout.trim());
    } catch {
      return null;
    }
  }
  const socket = env.XDG_RUNTIME_DIR
    ? ["--socket=" + path.join(env.XDG_RUNTIME_DIR, "ts.sock")]
    : null;
  const [docker, containers, self, serve] = await Promise.all([
    env.DOCKER_HOST &&
      probe(
        "docker",
        [
          "info",
          "--format",
          "{{.ServerVersion}}\t{{.Driver}}\t{{.Containers}}\t{{.ContainersRunning}}\t{{.Images}}",
        ],
        (text) => {
          const [version, driver, total, running, images] = text.split("\t");
          if (
            !version ||
            !driver ||
            ![total, running, images].every((n) => n && /^\d{1,10}$/.test(n))
          )
            return null;
          return {
            version,
            driver,
            total: Number(total),
            running: Number(running),
            images: Number(images),
          };
        },
      ),
    env.DOCKER_HOST &&
      probe(
        "docker",
        ["ps", "--all", "--last", "25", "--format", "{{.ID}}\t{{.Names}}\t{{.State}}"],
        (text) =>
          text
            .split("\n")
            .slice(0, 25)
            .flatMap((line) => {
              const [id, name, state] = line.split("\t");
              return id && name && state ? [{ id, name, state }] : [];
            }),
      ),
    socket &&
      probe("tailscale", [...socket, "status", "--json", "--peers=false"], (text) => {
        const status = JSON.parse(text);
        const name = status.Self?.DNSName || status.Self?.HostName;
        return {
          name: typeof name === "string" ? name : null,
          state: typeof status.BackendState === "string" ? status.BackendState : null,
        };
      }),
    socket &&
      probe("tailscale", [...socket, "serve", "status", "--json"], (text) => {
        const config = JSON.parse(text);
        return Object.keys(config.TCP ?? {}).length + Object.keys(config.Web ?? {}).length > 0;
      }),
  ]);
  return {
    docker: docker || null,
    containers: containers || null,
    tailscale: {
      name: self?.name ?? null,
      state: self?.state ?? null,
      serve: serve === null ? "unavailable" : serve ? "enabled" : "disabled",
    },
  };
}
