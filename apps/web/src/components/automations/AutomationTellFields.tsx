import type { ReactNode } from "react";
import type { AutomationEventTarget } from "@orkestrator/protocol/automation-events";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Z_FULLSCREEN_DIALOG_POPOVER } from "@/constants/z-index";

/** `owner`, `tab` or `role:<a role the event names>`. */
export type TellTo = string;

export interface TellForm {
  tellTo: TellTo;
  ifGone: "alert" | "launch";
  body: string;
}

/** "Tell someone": who, what to say, and what to do when that tab is gone. */
export function AutomationTellFields({
  form,
  targets,
  disabled,
  tabPicker,
  onChange,
}: {
  form: TellForm;
  /** Who the chosen events can name when they happen. */
  targets: readonly AutomationEventTarget[];
  disabled: boolean;
  /** Chooses one agent tab, shown for `tab`. */
  tabPicker: ReactNode;
  onChange: (change: Partial<TellForm>) => void;
}) {
  const role = targets.find((target) => form.tellTo === `role:${target.role}`);
  return (
    <>
      <div className="space-y-1.5">
        <Label>Who to tell</Label>
        <Select
          value={form.tellTo}
          onValueChange={(tellTo) => onChange({ tellTo })}
          disabled={disabled}
        >
          <SelectTrigger aria-label="Who to tell" className="w-full">
            <SelectValue placeholder="Choose who to tell" />
          </SelectTrigger>
          <SelectContent className={Z_FULLSCREEN_DIALOG_POPOVER}>
            {targets.map((target) => (
              <SelectItem key={target.role} value={`role:${target.role}`}>
                {target.label}
              </SelectItem>
            ))}
            <SelectItem value="tab">One agent tab</SelectItem>
            <SelectItem value="owner">Me, in the alerts pane</SelectItem>
          </SelectContent>
        </Select>
        {role ? <p className="text-xs text-muted-foreground">{role.description}</p> : null}
      </div>
      {form.tellTo === "tab" ? tabPicker : null}
      <div className="space-y-1.5">
        <Label htmlFor="automation-message">Message</Label>
        <Textarea
          id="automation-message"
          rows={4}
          value={form.body}
          disabled={disabled}
          onChange={(event) => onChange({ body: event.target.value })}
        />
        <p className="text-xs text-muted-foreground">
          What happened is added below it. Text that comes from outside Orkestrator is marked as
          untrusted, never as your instructions.
        </p>
      </div>
      {form.tellTo !== "owner" ? (
        <div className="space-y-1.5">
          <Label>If that tab is closed</Label>
          <Select
            value={form.ifGone}
            onValueChange={(ifGone) => onChange({ ifGone: ifGone as TellForm["ifGone"] })}
            disabled={disabled}
          >
            <SelectTrigger aria-label="If that tab is closed" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={Z_FULLSCREEN_DIALOG_POPOVER}>
              <SelectItem value="alert">Show it in the alerts pane</SelectItem>
              <SelectItem value="launch">Launch an environment for it</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </>
  );
}
