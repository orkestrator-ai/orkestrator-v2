/**
 * The command-line tool a provider runs on the machine Settings shows, and the
 * button that installs it there.
 *
 * That machine installs the tool of an enabled provider by itself, so the
 * button is for what is left: an install that failed, or a machine that does
 * not start one.
 *
 * Installing is the host's `toolchain-repair` task ("Repair agent tools" under
 * Machines → Updates): its lock, its checks and its pinned versions. The task
 * belongs to that machine's backend, so leaving this page does not stop it and
 * one that another client started shows here too. Everything is read from the
 * machine: `missing` is a stated status, never worked out from an error's text.
 */
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, Download, Loader2, RotateCcw } from "lucide-react";
import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  AGENT_PLATFORM_TOOLS,
  nextToolInstallAttempt,
  toolsWaitingForRestart,
} from "@orkestrator/protocol/agent-tools";
import type { HostMaintenanceSnapshot, HostTask } from "@orkestrator/protocol/host-maintenance";
import { Button } from "@/components/ui/button";
import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import * as backend from "@/lib/backend";
import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import { cn } from "@/lib/utils";
import { useAccountMachine } from "../account-machine";
import { SETTINGS_CARD_CLASS } from "../SettingsPageLayout";

const TASK_POLL_MS = 2_000;
/**
 * Polls in a row that may find nothing going on before a tool that works, a copy
 * on PATH, is left alone. Long enough to see the install that follows when the
 * provider was just enabled, or when a retry is due.
 */
const IDLE_POLLS = 8;

function repairOf(snapshot: HostMaintenanceSnapshot | null): HostTask | null {
  return snapshot?.tasks["toolchain-repair"] ?? null;
}

function sameStep(left: HostTask | null, right: HostTask | null): boolean {
  return left?.id === right?.id && left?.state === right?.state;
}

function retryText(remainingMs: number): string {
  const minutes = Math.ceil(remainingMs / 60_000);
  const wait = minutes <= 1 ? "less than a minute" : `${minutes} minutes`;
  return `Orkestrator tries again by itself in ${wait}.`;
}

interface ManagedToolSectionProps {
  platform: AgentPlatform;
  /** Enabled in the machine's saved settings: only those platforms' tools are installed. */
  enabled: boolean;
  /** The tool appeared while this page was open: read again what needed it. */
  onInstalled: () => void;
  /** The provider's other sections; `missing` hides the ones that cannot work without the tool. */
  children: (missing: boolean) => ReactNode;
}

/** Remounts for another machine or platform, so no answer crosses over. */
export function ManagedToolSection(props: ManagedToolSectionProps) {
  const { machine } = useAccountMachine();
  return <MachineTool key={JSON.stringify([machine, props.platform])} {...props} />;
}

function MachineTool({ platform, enabled, onInstalled, children }: ManagedToolSectionProps) {
  const { machine, name } = useAccountMachine();
  const toolName = AGENT_PLATFORM_TOOLS[platform];
  const { state, refresh } = useCoordinatedRead<HostMaintenanceSnapshot>({
    key: { resource: "host-tools", target: machine ?? "backend" },
    enabled: enabled && toolName !== null,
    read: () => backend.getHostMaintenance(true, machine),
    trackState: true,
  });
  const snapshot = state?.hasValue ? (state.value ?? null) : null;
  const [polled, setPolled] = useState<HostTask | null>();
  const [polledAt, setPolledAt] = useState(() => Date.now());
  const [starting, setStarting] = useState(false);
  // A refused click, and the last task there was then: a newer one replaces it.
  const [refusal, setRefusal] = useState<{ error: string; taskId: string | null } | null>(null);
  const [idlePolls, setIdlePolls] = useState(0);
  const [idleFor, setIdleFor] = useState(enabled);
  if (idleFor !== enabled) {
    setIdleFor(enabled);
    setIdlePolls(0);
  }
  // Counts what an install learned itself, so an answer asked for before is dropped.
  const installSteps = useRef(0);

  const tool = snapshot?.tools?.find((entry) => entry.name === toolName);
  const missing = tool?.source === "missing";
  // A copy of the machine's own is used until the managed one is there.
  const unmanaged = missing || tool?.source === "path";
  const task = polled === undefined ? repairOf(snapshot) : polled;
  // A finished task counts once the tools were read after it.
  const settling = unmanaged && !sameStep(task, repairOf(snapshot));
  const running = task?.state === "running";
  const busy = starting || running || settling;
  const needsRestart =
    unmanaged && !busy && toolName !== null && snapshot !== null
      ? toolsWaitingForRestart(snapshot).includes(toolName)
      : false;
  const watching = missing || (unmanaged && (busy || needsRestart || idlePolls < IDLE_POLLS));

  const reconcile = useEffectEvent(async () => {
    // Its restart changes the tools but leaves the finished task as it was.
    if (needsRestart) return void (await refresh());
    const askedAt = installSteps.current;
    const next = repairOf(await backend.getHostMaintenance(false, machine));
    if (askedAt !== installSteps.current) return;
    setPolled(next);
    const now = Date.now();
    setPolledAt(now);
    const active = next?.state === "running" || nextToolInstallAttempt(next, now) !== null;
    setIdlePolls((count) => (active ? 0 : count + 1));
    if (next?.state !== "running" && !sameStep(next, repairOf(snapshot))) await refresh();
  });
  useEffect(() => {
    if (!watching) return;
    return startCoordinatedPoll({
      resource: "host-tool-install",
      target: machine ?? "",
      intervalMs: TASK_POLL_MS,
      read: () => reconcile(),
    });
  }, [machine, watching]);

  const source = tool?.source;
  const lastSource = useRef(source);
  const [installedHere, setInstalledHere] = useState(false);
  const announceInstalled = useEffectEvent(onInstalled);
  useEffect(() => {
    const before = lastSource.current;
    if (source !== undefined) lastSource.current = source;
    if (before === undefined || before === "managed" || source !== "managed") return;
    setInstalledHere(true);
    announceInstalled();
  }, [source]);

  const install = async () => {
    installSteps.current += 1;
    setStarting(true);
    setRefusal(null);
    try {
      setPolled(await backend.startHostToolchainRepair(machine));
    } catch (error) {
      const answer = await backend.getHostMaintenance(false, machine).catch(() => null);
      const current = answer ? repairOf(answer) : task;
      if (answer) setPolled(current);
      // Refused because one already runs there: that one is shown instead.
      if (current?.state !== "running") {
        setRefusal({
          error: error instanceof Error ? error.message : String(error),
          taskId: current?.id ?? null,
        });
      }
    } finally {
      installSteps.current += 1;
      setStarting(false);
    }
  };

  const label = AGENT_PLATFORM_LABELS[platform];
  const where = name ?? "this machine";
  const refused = refusal?.taskId === (task?.id ?? null) ? refusal : null;
  const failure = busy
    ? null
    : (refused?.error ?? (task?.state === "failed" ? (task.error ?? "unknown error") : null));
  const nextAttempt = failure ? nextToolInstallAttempt(task, polledAt) : null;

  return (
    <>
      {tool ? (
        <section aria-label={`${label} tool`} className={cn(SETTINGS_CARD_CLASS, "p-4")}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-64">
              <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                <Download aria-hidden="true" className="h-4 w-4" />
                Tool
                <span
                  className={cn(
                    "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
                    missing || needsRestart
                      ? "bg-amber-500/10 text-amber-500"
                      : "bg-success/10 text-success",
                  )}
                >
                  {missing || needsRestart ? (
                    <AlertCircle aria-hidden="true" className="h-3 w-3" />
                  ) : (
                    <CheckCircle2 aria-hidden="true" className="h-3 w-3" />
                  )}
                  {needsRestart ? "Restart needed" : missing ? "Not installed" : "Installed"}
                </span>
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {needsRestart
                  ? missing
                    ? `The tool is downloaded, but the Orkestrator on ${where} cannot switch to it while it runs. Restart Orkestrator there to use ${label}.`
                    : `The managed tool is downloaded, but the Orkestrator on ${where} cannot switch to it while it runs. The copy already there stays in use until you restart Orkestrator there.`
                  : missing
                    ? `${label} is not installed on ${where}. Install downloads version ${tool.pinnedVersion} there and checks it. Running agents are not interrupted.`
                    : tool.source === "path"
                      ? `Uses the copy already on ${where}, which Orkestrator does not manage.`
                      : `${
                          tool.installedVersion
                            ? `Version ${tool.installedVersion}, installed and checked on ${where}.`
                            : `Installed on ${where}, version unavailable.`
                        }${installedHere ? " New sessions and terminals use it now." : ""}`}
                {missing && !needsRestart && platform === "pi"
                  ? " Native sessions work without it; terminal tabs need it."
                  : null}
              </p>
            </div>
            {(missing && !needsRestart) || (unmanaged && (busy || failure)) ? (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                aria-label={
                  busy ? `Installing ${label}` : `${failure ? "Try again" : "Install"}: ${label}`
                }
                onClick={() => void install()}
              >
                {busy ? (
                  <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                ) : failure ? (
                  <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
                ) : (
                  <Download aria-hidden="true" className="h-3.5 w-3.5" />
                )}
                {busy ? "Installing…" : failure ? "Try again" : "Install"}
              </Button>
            ) : null}
          </div>
          {unmanaged && busy ? (
            <p role="status" className="mt-3 text-xs text-muted-foreground">
              {(running ? task.stage : null) ??
                (settling ? "Checking the installed tool…" : "Starting…")}
            </p>
          ) : null}
          {unmanaged && !needsRestart && failure ? (
            <p role="alert" className="mt-3 flex items-start gap-2 text-xs text-failure">
              <AlertCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                Installation failed: {failure}{" "}
                <span className="mt-1 block text-muted-foreground">
                  The tools that were already there are unchanged.
                  {nextAttempt === null ? null : ` ${retryText(nextAttempt - polledAt)}`}
                </span>
              </span>
            </p>
          ) : null}
        </section>
      ) : null}
      {children(missing)}
    </>
  );
}
