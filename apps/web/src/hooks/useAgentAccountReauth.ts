import { useCallback, useEffect, useRef, useState } from "react";
import { useAccountMachine } from "@/components/settings/account-machine";
import type {
  AgentAccountLoginProgress,
  AgentAccountPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { useScopeBackend } from "@/hooks/useScopeBackend";

const POLL_INTERVAL_MS = 1_500;
const IDLE: AgentAccountLoginProgress = { state: "idle" };

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Backend-owned sign-in survives unmount; reads are serialized and fenced by lifecycle. */
export function useAgentAccountReauth(
  platform: AgentAccountPlatform,
  enabled = true,
  failureAt?: string,
) {
  const nodeBackend = useScopeBackend();
  const { machine } = useAccountMachine();
  const [progress, setProgress] = useState<AgentAccountLoginProgress>(IDLE);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const current = useRef(IDLE);
  const epoch = useRef(0);
  const pending = progress.state === "pending";
  // A new platform, machine, failure or enablement starts from idle. Reset
  // while rendering so the previous scope's result is never shown for this one;
  // the effect below fences that scope's in-flight reads.
  const scope = JSON.stringify([platform, enabled, failureAt ?? null, machine]);
  const [renderedScope, setRenderedScope] = useState(scope);
  if (renderedScope !== scope) {
    setRenderedScope(scope);
    setProgress(IDLE);
    setError(null);
  }

  const adopt = useCallback(
    async (next: AgentAccountLoginProgress) => {
      const version = epoch.current;
      if (next.operationId && next.accountId) {
        const accounts = await nodeBackend.listAgentAccounts(machine);
        if (epoch.current !== version) return;
        if (accounts.active[platform] !== next.accountId) next = IDLE;
      }
      if (next.platform !== platform || next.mode !== "reauthenticate") {
        // A result remains visible after another reader dismisses it.
        if (current.current.state === "succeeded" || current.current.state === "failed") return;
        next = IDLE;
      }
      current.current = next;
      setProgress(next);
      setError(next.state === "failed" ? (next.error ?? "The sign-in did not complete") : null);
      // Keep terminal results in the backend so every remounted card can recover
      // them. A successful poll must never cancel a different operation.
    },
    [platform, machine, nodeBackend],
  );

  useEffect(() => {
    const version = ++epoch.current;
    current.current = IDLE;
    // Older bridges use an epoch sentinel for terminal rows. Such a row has
    // no trustworthy failure time; only a sign-in from this visit can recover it.
    const parsedFailureAt = failureAt ? Date.parse(failureAt) : undefined;
    const failureTime =
      parsedFailureAt === undefined
        ? undefined
        : Number.isFinite(parsedFailureAt) && parsedFailureAt > 0
          ? parsedFailureAt
          : Date.now();
    if (enabled) {
      void nodeBackend
        .getAgentAccountLogin(machine)
        .then(async (existing) => {
          if (
            existing.completedAt &&
            failureTime !== undefined &&
            Date.parse(existing.completedAt) < failureTime
          )
            return;
          if (epoch.current === version) await adopt(existing);
        })
        .catch(() => undefined);
    }
    return () => {
      epoch.current += 1;
    };
  }, [adopt, enabled, platform, failureAt, machine, nodeBackend]);

  useEffect(() => {
    if (!enabled || !pending) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const version = epoch.current;
    const poll = async () => {
      try {
        const next = await nodeBackend.getAgentAccountLogin(machine);
        if (active && epoch.current === version) await adopt(next);
      } catch {
        /* Retry transient read failures while pending. */
      }
      if (active && epoch.current === version && current.current.state === "pending") {
        timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
      }
    };
    timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled, pending, adopt, machine, nodeBackend]);

  const start = useCallback(async () => {
    if (!enabled) return;
    const version = ++epoch.current;
    current.current = IDLE;
    setProgress(IDLE);
    setError(null);
    setStarting(true);
    try {
      const next = await nodeBackend.startAgentAccountLogin(
        platform,
        { reauthenticate: true },
        machine,
      );
      if (epoch.current !== version) return;
      await adopt(next);
      if (epoch.current === version) return next.operationId;
    } catch (cause) {
      if (epoch.current === version) setError(messageOf(cause));
    } finally {
      if (epoch.current === version) setStarting(false);
    }
  }, [adopt, enabled, platform, machine, nodeBackend]);

  const cancel = useCallback(async () => {
    const operationId = current.current.operationId;
    if (!operationId) return;
    const version = ++epoch.current;
    current.current = IDLE;
    setProgress(IDLE);
    setError(null);
    try {
      const next = await nodeBackend.cancelAgentAccountLogin(operationId, machine);
      if (epoch.current === version) await adopt(next);
    } catch (cause) {
      if (epoch.current === version) setError(messageOf(cause));
    }
  }, [adopt, machine, nodeBackend]);

  return { progress, error, starting, start, cancel, reportError: setError };
}
