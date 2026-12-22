import { TimerReset } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { SETTINGS_CARD_CLASS, SettingsRow, SettingsSectionHeader } from "./SettingsPageLayout";

/**
 * Whether a tab a usage limit stopped continues by itself at the reset (on), or
 * waits for the "Resume at reset" button on it (off, the default).
 */
export function UsageLimitResumeSetting({
  checked,
  onCheckedChange,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-3" data-testid="usage-limit-resume-setting">
      <SettingsSectionHeader icon={<TimerReset className="h-4 w-4" />} title="Usage limits">
        What happens to work that stopped because an account ran out of usage.
      </SettingsSectionHeader>
      <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
        <SettingsRow
          label="Resume work when a usage limit resets"
          htmlFor="usage-limit-resume"
          description={
            <span id="usage-limit-resume-description">
              {checked
                ? "On: a Claude or Codex tab that a usage limit stopped continues by itself once the limit resets. You can cancel it in the tab."
                : "Off: a Claude or Codex tab that a usage limit stopped offers a “Resume at reset” button, and nothing continues until you press it."}{" "}
              Your own message or Stop cancels it. If this computer was off for more than a day
              after the reset, the tab asks first.
            </span>
          }
        >
          <Switch
            id="usage-limit-resume"
            aria-label="Resume work when a usage limit resets"
            aria-describedby="usage-limit-resume-description"
            checked={checked}
            disabled={disabled}
            onCheckedChange={onCheckedChange}
          />
        </SettingsRow>
      </div>
    </div>
  );
}
