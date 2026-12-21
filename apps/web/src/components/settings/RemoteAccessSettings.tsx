import type { BackendId } from "@orkestrator/protocol/federation";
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
  return (
    <SettingsPageLayout
      title="Remote access"
      description={`Control interactive agent shells on ${name || "this machine"} over the existing HTTPS connection. Both machines must allow access. SSH and agent permissions are separate.`}
    >
      {(error || failure) && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-sm text-amber-400"
        >
          {error
            ? view
              ? "Connection lost. These settings may be out of date."
              : "Remote access unavailable. Check the connection and both app versions."
            : failure?.action === "terminate"
              ? "Could not confirm that the shell stopped. Check Active sessions on both machines."
              : "Could not confirm this change. Check the current settings."}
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
          <SettingField setting="remote-access.mode" explain={false}>
            <fieldset disabled={saving || error}>
              <legend className="mb-3 text-sm font-medium">Orkestrator shell</legend>
              <div className={SETTINGS_CARD_CLASS + " divide-y divide-divider"}>
                {options.map(([mode, label, description]) => (
                  <label
                    key={mode}
                    className="flex cursor-pointer items-start gap-3 p-4 hover:bg-white/5"
                  >
                    <input
                      type="radio"
                      name="remote-shell-mode"
                      aria-label={label}
                      className="mt-1 accent-primary"
                      checked={view.mode === mode}
                      onChange={() =>
                        void change({
                          action: "policy",
                          mode,
                          disabled: view.disabled,
                          revision: view.revision,
                        })
                      }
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
                {view.machines.map(({ id, name }) => (
                  <label key={id} className="flex items-center justify-between gap-4 p-4 text-sm">
                    <span className="min-w-0 break-all">
                      {name}
                      <span className="block text-xs text-muted-foreground">{id}</span>
                    </span>
                    <Switch
                      aria-label={`Allow shells with ${name}`}
                      disabled={saving || error}
                      checked={!view.disabled.includes(id)}
                      onCheckedChange={(on) =>
                        void change({
                          action: "policy",
                          revision: view.revision,
                          mode: view.mode,
                          disabled: on
                            ? view.disabled.filter((x) => x !== id)
                            : [...view.disabled, id],
                        })
                      }
                    />
                  </label>
                ))}
              </div>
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
                    disabled={saving}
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
