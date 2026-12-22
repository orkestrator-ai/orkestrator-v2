import type { BackendId } from "@orkestrator/protocol/federation";
import type { RemoteAccessView } from "@orkestrator/protocol/contract/domains/nodes";
import { useRemoteAccess } from "@/lib/portal/use-remote-access";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { SettingField } from "./search/SettingField";
import {
  SettingsPageLayout,
  SettingsSectionHeader,
  SETTINGS_CARD_CLASS,
} from "./SettingsPageLayout";
import { useAccountMachine } from "./account-machine";

const options = [
  ["off", "No Orkestrator shell", "Refuse all sessions through Orkestrator."],
  ["ask", "With approval", "Ask before each session. Unanswered requests expire after 90 seconds."],
  [
    "always",
    "Always allow",
    "Let eligible agents open shells without asking when both machines allow it.",
  ],
] as const;

/** Enough of a SHA-256 to compare by eye; the whole of it is in the tooltip. */
function Fingerprint({ value }: { value: string }) {
  return (
    <code title={value} className="break-words text-foreground">
      {value
        .slice(0, 24)
        .match(/.{1,4}/g)
        ?.join(" ")}
    </code>
  );
}

/** Where the choice can be made, for a window whose changes the backend refuses. */
function readOnlyReason(changes: RemoteAccessView["changes"], name: string): string | null {
  switch (changes) {
    case "allowed":
      return null;
    case "desktop":
      return "This window can only show these settings. Change them in the Orkestrator desktop app.";
    case "unconfirmed":
      return `${name} does not trust this command machine's key. In the desktop app on ${name}, open Remote access, compare the key with the one this machine shows in its own settings, and choose Trust key.`;
    case "blocked":
      return `${name} blocks this command machine. Allow it again in the desktop app on ${name}.`;
  }
}

export function RemoteAccessSettings() {
  const { machine, name } = useAccountMachine();
  return (
    <AccessPanel
      key={machine ?? "local"}
      machine={(machine as BackendId | undefined) ?? undefined}
      name={name}
    />
  );
}
function AccessPanel({ machine, name }: { machine?: BackendId; name: string | null }) {
  const { view, error, saving, change, refresh, failure } = useRemoteAccess(machine);
  const label = name || "this machine";
  const readOnly = view ? readOnlyReason(view.changes, name || "That machine") : null;
  const locked = saving || error || readOnly !== null;
  const save = (
    policy: Partial<Pick<RemoteAccessView, "mode" | "disabled">> & {
      controllers?: { id: string; fingerprint: string }[];
    },
  ) => {
    if (view)
      void change({
        action: "policy",
        mode: view.mode,
        disabled: view.disabled,
        revision: view.revision,
        ...policy,
      });
  };
  return (
    <SettingsPageLayout
      title="Remote access"
      description={`Control interactive agent shells on ${label} over the existing HTTPS connection. Both machines must allow access. SSH and agent permissions are separate.`}
    >
      {(error || failure) && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-sm text-amber-400"
        >
          <span className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">
            {error
              ? view
                ? "Connection lost. These settings may be out of date."
                : "Remote access unavailable. Check the connection and both app versions."
              : failure?.action === "terminate"
                ? "Could not confirm that the shell stopped. Check Active sessions on both machines."
                : "Could not confirm this change. Check the current settings."}
            {!error && failure?.reason && (
              <span className="mt-1 block text-xs">{failure.reason}</span>
            )}
          </span>
          <Button variant="outline" size="sm" onClick={refresh}>
            Refresh
          </Button>
        </div>
      )}
      {!view && !error && (
        <div role="status" aria-label="Loading remote access" className="space-y-4">
          <Skeleton className="h-7 w-40" />
          <Skeleton className="h-52 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}
      {view && (
        <>
          {readOnly && (
            <p role="note" className={SETTINGS_CARD_CLASS + " p-4 text-sm"}>
              {readOnly}
            </p>
          )}
          {view.auditFailed && (
            <p role="alert" className="text-sm text-amber-400">
              The audit log on {label} could not be written, so every shell was ended. None opens
              until it can be written again. Check that its disk is not full.
            </p>
          )}
          <SettingField setting="remote-access.mode" explain={false}>
            <fieldset disabled={locked}>
              <legend className="mb-3 text-sm font-medium">Orkestrator shell</legend>
              <div className={SETTINGS_CARD_CLASS + " divide-y divide-divider"}>
                {options.map(([mode, label, description]) => (
                  <label
                    key={mode}
                    className={
                      "flex items-start gap-3 p-4 " +
                      (locked ? "opacity-60" : "cursor-pointer hover:bg-white/5")
                    }
                  >
                    <input
                      type="radio"
                      name="remote-shell-mode"
                      aria-label={label}
                      className="mt-1 accent-primary"
                      checked={view.mode === mode}
                      onChange={() => save({ mode })}
                    />
                    <span>
                      <span className="block text-sm font-medium">{label}</span>
                      <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
                        {description}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                A shell can read and change files as the destination account. Tightening access ends
                affected sessions.
              </p>
            </fieldset>
          </SettingField>
          <SettingField setting="remote-access.machines" explain={false} className="space-y-3">
            <SettingsSectionHeader title="Machine access">
              Turning a machine off blocks it even under Always allow.
            </SettingsSectionHeader>
            {view.machines.length === 0 ? (
              <p className="text-sm text-muted-foreground">No paired machines.</p>
            ) : (
              <div className={SETTINGS_CARD_CLASS + " divide-y divide-divider"}>
                {view.machines.map(({ id, name: peer, key }) => {
                  const blocked = view.disabled.includes(id);
                  return (
                    <div key={id} className="space-y-3 p-4 text-sm">
                      <label className="flex items-center justify-between gap-4">
                        <span className="min-w-0 break-all">
                          {peer}
                          <span className="block text-xs text-muted-foreground">{id}</span>
                        </span>
                        <Switch
                          aria-label={`Allow shells with ${peer}`}
                          disabled={locked || (blocked && !view.unblock)}
                          checked={!blocked}
                          onCheckedChange={(on) =>
                            save({
                              disabled: on
                                ? view.disabled.filter((x) => x !== id)
                                : [...view.disabled, id],
                            })
                          }
                        />
                      </label>
                      {key && (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                          <div className="min-w-0 flex-1 basis-56 space-y-1">
                            <div>
                              {key.state === "trusted" ? "Trusted key " : "Key "}
                              <Fingerprint value={key.fingerprint} />
                            </div>
                            {key.state !== "trusted" && (
                              <div className="text-amber-400">
                                {key.state === "changed"
                                  ? `The key of ${peer} changed, so its shells are refused.`
                                  : `Shells from ${peer} are refused until you trust its key.`}{" "}
                                Compare it with the key shown on {peer} under Remote access.
                                {view.mode === "off" && " Allow the Orkestrator shell first."}
                              </div>
                            )}
                          </div>
                          {key.state !== "trusted" && view.changes === "allowed" && (
                            <Button
                              size="sm"
                              variant="outline"
                              aria-label={`Trust the key of ${peer}`}
                              disabled={locked || blocked || view.mode === "off"}
                              onClick={() =>
                                save({ controllers: [{ id, fingerprint: key.fingerprint }] })
                              }
                            >
                              Trust key
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {view.fingerprint && view.machines.length > 0 && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                Key of {label}: <Fingerprint value={view.fingerprint} />. The other machines show
                the same one before they trust it.
              </p>
            )}
          </SettingField>
          <section className="space-y-3">
            <SettingsSectionHeader title="Active sessions" />
            {!view.sessions.length ? (
              <p className="text-sm text-muted-foreground">No active shells.</p>
            ) : (
              view.sessions.map((row) => (
                <div
                  key={row.id}
                  className={
                    SETTINGS_CARD_CLASS + " flex flex-wrap items-center justify-between gap-3 p-4"
                  }
                >
                  <div className="min-w-0 flex-1 basis-56 space-y-1 break-words text-xs text-muted-foreground">
                    <div className="text-sm font-medium text-foreground">
                      {row.source} → {row.target}
                    </div>
                    <div>{row.agent}</div>
                    <div>{row.scope}</div>
                    <div>Started {new Date(row.startedAt).toLocaleString()}</div>
                    {row.state === "closing" && (
                      <div className="text-amber-400">
                        Access has ended, but the process is not confirmed stopped.
                      </div>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="destructive"
                    // A blocked command machine can still end what it started.
                    disabled={saving || (readOnly !== null && view.changes !== "blocked")}
                    onClick={() => void change({ action: "terminate", id: row.id })}
                  >
                    {row.state === "closing" ? "Retry stop" : "Terminate"}
                  </Button>
                </div>
              ))
            )}
          </section>
        </>
      )}
    </SettingsPageLayout>
  );
}
