import { useState } from "react";
import { ArrowRightLeft } from "lucide-react";
import {
  isValidFileTransferLimitMbps,
  MAX_FILE_TRANSFER_LIMIT_MBPS,
} from "@orkestrator/protocol/node-transfers";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import * as backend from "@/lib/backend";
import { cn } from "@/lib/utils";
import { useAccountMachine } from "./account-machine";
import { useSettingsConfig } from "./settings-config";
import { SETTINGS_CARD_CLASS, SettingsSectionHeader } from "./SettingsPageLayout";

/**
 * The machine's own speed limit for file transfers, in megabits per second.
 * Blank, the default, uses the whole link. Saved when the field is left.
 */
export function FileTransferLimitSetting({ limit }: { limit: number | undefined }) {
  // A stored value that changes while the field is open replaces the draft.
  return <LimitField key={limit ?? "none"} limit={limit} />;
}

function LimitField({ limit }: { limit: number | undefined }) {
  const stored = limit === undefined ? "" : String(limit);
  const [draft, setDraft] = useState(stored);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { machine } = useAccountMachine();
  const { setConfig } = useSettingsConfig();

  const save = async () => {
    const text = draft.trim();
    if (text === stored || saving) return;
    const value = text === "" ? undefined : Number(text);
    if (value !== undefined && !isValidFileTransferLimitMbps(value)) {
      setError(
        `Enter a whole number from 1 to ${MAX_FILE_TRANSFER_LIMIT_MBPS.toLocaleString()}, or leave it blank.`,
      );
      return;
    }
    setError(null);
    setSaving(true);
    try {
      setConfig(
        await (value === undefined
          ? backend.patchGlobalConfig({}, { unset: ["fileTransferLimitMbps"], machine })
          : backend.patchGlobalConfig({ fileTransferLimitMbps: value }, { machine })),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="file-transfer-limit-setting">
      <SettingsSectionHeader icon={<ArrowRightLeft className="h-4 w-4" />} title="File transfers">
        Files and folders copied between your machines.
      </SettingsSectionHeader>
      <div className={cn(SETTINGS_CARD_CLASS, "p-4")}>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-64 space-y-1">
            <Label htmlFor="file-transfer-limit" className="text-sm font-medium">
              Speed limit for this machine
            </Label>
            <p
              id="file-transfer-limit-description"
              className="text-xs leading-relaxed text-muted-foreground"
            >
              All of its file transfers together, sent and received. Blank uses the whole
              connection.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Input
              id="file-transfer-limit"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_FILE_TRANSFER_LIMIT_MBPS}
              step={1}
              value={draft}
              placeholder="No limit"
              disabled={saving}
              aria-invalid={error ? true : undefined}
              aria-describedby="file-transfer-limit-description"
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => void save()}
              onKeyDown={(event) => {
                if (event.key === "Enter") void save();
              }}
              className="w-28"
            />
            <span className="text-xs text-muted-foreground">Mbit/s</span>
          </div>
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-xs text-failure">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
