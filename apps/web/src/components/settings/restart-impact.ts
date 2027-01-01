import type { HostRestartImpact } from "@orkestrator/protocol/host-maintenance";

/**
 * "2 agents working · 1 build pipeline · 3 host terminals · 2 host servers
 * (they restart too)", or that nothing is running.
 */
export function describeRestartImpact(impact: HostRestartImpact): string {
  const parts: string[] = [];
  const plural = (count: number, one: string, many = `${one}s`) =>
    `${count} ${count === 1 ? one : many}`;
  if (impact.workingAgents) parts.push(`${plural(impact.workingAgents, "agent")} working`);
  if (impact.waitingAgents)
    parts.push(`${plural(impact.waitingAgents, "agent")} waiting for an answer`);
  if (impact.unknownAgents)
    parts.push(`${plural(impact.unknownAgents, "agent")} with unknown activity`);
  if (impact.activePipelines) parts.push(plural(impact.activePipelines, "build pipeline"));
  const containerTerminals = Math.min(impact.containerTerminals ?? 0, impact.terminals);
  const hostTerminals = impact.terminals - containerTerminals;
  if (hostTerminals) parts.push(plural(hostTerminals, "host terminal"));
  if (containerTerminals)
    parts.push(
      `${plural(containerTerminals, "container terminal")} (${
        containerTerminals === 1 ? "its shell keeps" : "their shells keep"
      } running)`,
    );
  if (impact.hostServers)
    parts.push(
      `${plural(impact.hostServers, "host server")} (${
        impact.hostServers === 1 ? "it restarts" : "they restart"
      } too)`,
    );
  return parts.length > 0 ? parts.join(" · ") : "Nothing is running on the host right now.";
}
