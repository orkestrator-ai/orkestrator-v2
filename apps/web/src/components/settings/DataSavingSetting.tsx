import { Gauge } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useSlowLinkReason, type SlowLinkReason } from "@/lib/link-quality";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { SETTINGS_CARD_CLASS, SettingsSectionHeader } from "./SettingsPageLayout";
import { cn } from "@/lib/utils";

/** How this device came to treat its connection as slow, in the user's words. */
function slowLinkCause(reason: SlowLinkReason): string | null {
  switch (reason.kind) {
    case "setting":
      return null;
    case "device":
      return "This device reports a mobile, hotspot or Low Data Mode connection.";
    case "browser":
      return "The browser reports a slow or data-saving connection.";
    case "round-trip":
      return `Each request takes about ${Math.round(reason.roundTripMs / 10) * 10} ms to be answered.`;
    case "throughput":
      return `Downloads run at about ${Math.max(10, Math.round(reason.bitsPerSecond / 10_000) * 10)} kbit/s.`;
  }
}

/**
 * This client's data-saving preference. It is stored on this device only and
 * slows only this device's background refreshes; other devices and the
 * backend keep their own cadence. While the app adapts to a slow connection by
 * itself, a line says so and why; the switch always wins over that.
 */
export function DataSavingSetting() {
  const dataSaving = useUIChromeStore((state) => state.dataSaving);
  const setDataSaving = useUIChromeStore((state) => state.setDataSaving);
  const slowLink = useSlowLinkReason();
  const cause = slowLink ? slowLinkCause(slowLink) : null;
  return (
    <div className="space-y-3" data-testid="data-saving-setting">
      <SettingsSectionHeader icon={<Gauge className="h-4 w-4" />} title="Data saving">
        For a metered or slow connection. Applies to this device only.
      </SettingsSectionHeader>
      <div className={cn(SETTINGS_CARD_CLASS, "p-4")}>
        <div className="flex items-center justify-between gap-6">
          <div className="min-w-0 space-y-1">
            <Label htmlFor="data-saving" className="text-sm font-medium">
              Refresh less often in the background
            </Label>
            <p className="text-xs leading-relaxed text-muted-foreground">
              A running agent refreshes every second instead of every half second, and an open Files
              panel or reviewer tab slows down while nothing changes. Approvals, questions, errors
              and finished turns still appear as soon as the machine announces them. It also turns
              on what the app does by itself on a slow connection: features load when you open them,
              pictures show at a reduced size until opened, and a conversation loads before its
              menus.
            </p>
          </div>
          <Switch
            id="data-saving"
            aria-label="Data saving"
            checked={dataSaving}
            onCheckedChange={setDataSaving}
          />
        </div>
        <div role="status">
          {cause ? (
            <p
              className="mt-3 border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground"
              data-testid="slow-link-status"
            >
              <span className="font-medium text-foreground">Adapting to a slow connection.</span>{" "}
              {cause} It ends by itself once the connection is faster.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
