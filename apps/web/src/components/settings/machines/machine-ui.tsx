import { useState, type ReactNode } from "react";
import { ChevronRight, Eye, EyeOff, KeyRound } from "lucide-react";
import type { ConnectionList } from "@orkestrator/protocol/connections";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { machineDotClass, machineOutlineClass } from "@/lib/federation/machine-colors";
import { cn } from "@/lib/utils";
import type { ConnectionsApi } from "./useMachines";

/**
 * The machine's colour, filled while it is connected and as an outline
 * while it is not. The status is also in the accessible label and the row
 * text, so colour and fill are never the only signal.
 */
export function MachineStatusDot({
  colorToken,
  connected,
  label,
  decorative = false,
  className,
}: {
  colorToken: string | undefined;
  connected: boolean;
  /** For example "Build box: Connected". */
  label: string;
  /** The surrounding text already says the name and status. */
  decorative?: boolean;
  className?: string;
}) {
  return (
    <span
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
      title={label}
      data-testid="machine-status-dot"
      data-connected={connected ? "true" : "false"}
      data-machine-color={colorToken ?? "neutral"}
      className={cn(
        "inline-block size-2.5 shrink-0 rounded-full",
        "forced-colors:border forced-colors:border-[CanvasText]",
        connected
          ? cn(machineDotClass(colorToken), "ring-2 ring-white/10")
          : cn("border-[1.5px] bg-transparent", machineOutlineClass(colorToken)),
        className,
      )}
    />
  );
}

export function formatMachineTime(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    date,
  );
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export function FormError({ message }: { message: string }) {
  return (
    <div
      className="rounded-md border border-failure/25 bg-failure/[0.07] px-3 py-2 text-sm text-failure"
      role="alert"
    >
      {message}
    </div>
  );
}

/** A gateway token field that can be revealed while it is typed; saved tokens are never shown. */
export function TokenInput({
  id,
  value,
  onChange,
  disabled,
  required = false,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <Input
        id={id}
        type={visible ? "text" : "password"}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        className="pr-10 font-mono text-xs"
        disabled={disabled}
        required={required}
        placeholder={placeholder}
      />
      <button
        type="button"
        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-zinc-500 hover:text-zinc-200 focus-hairline"
        onClick={() => setVisible((current) => !current)}
        aria-label={visible ? "Hide gateway token" : "Show gateway token"}
        disabled={disabled}
      >
        {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  );
}

/** How a section folds to its title and one line; see `useSectionDisclosure`. */
export interface SectionDisclosure {
  open: boolean;
  /** Something inside needs attention, so it cannot be folded away. */
  locked: boolean;
  onOpenChange: (open: boolean) => void;
  /** Takes the description's place while the section is folded. */
  summary: ReactNode;
}

/**
 * Folds a section until the user opens it. While `attention` holds (an error,
 * or setup that is missing something) the section is open and stays so; it is
 * left open afterwards, so it never closes under someone fixing it. Undefined,
 * and so always open, unless `enabled`.
 */
export function useSectionDisclosure({
  enabled,
  attention,
  summary,
}: {
  enabled: boolean;
  attention: boolean;
  summary: ReactNode;
}): SectionDisclosure | undefined {
  const [open, setOpen] = useState(attention);
  if (attention && !open) setOpen(true);
  return enabled
    ? { open: open || attention, locked: attention, onOpenChange: setOpen, summary }
    : undefined;
}

/** A titled block inside the machine dialogs. */
export function MachineSection({
  title,
  description,
  action,
  children,
  testId,
  disclosure,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  testId?: string;
  disclosure?: SectionDisclosure | undefined;
}) {
  const text = disclosure && !disclosure.open ? disclosure.summary : description;
  const header = (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h4 className="text-sm font-medium text-zinc-100">
          {disclosure && !disclosure.locked ? (
            <CollapsibleTrigger className="group -ml-1 flex items-center gap-1 rounded-sm pr-1 focus-hairline">
              <ChevronRight
                className="size-4 shrink-0 text-zinc-500 transition-transform group-hover:text-zinc-200 group-data-[state=open]:rotate-90"
                aria-hidden="true"
              />
              {title}
            </CollapsibleTrigger>
          ) : (
            title
          )}
        </h4>
        {text ? (
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-500 [overflow-wrap:anywhere]">
            {text}
          </p>
        ) : null}
      </div>
      {action}
    </div>
  );
  const testProps = testId ? { "data-testid": testId } : {};
  if (!disclosure) {
    return (
      <section className="space-y-3" {...testProps}>
        {header}
        {children}
      </section>
    );
  }
  return (
    <Collapsible asChild open={disclosure.open} onOpenChange={disclosure.onOpenChange}>
      <section className="space-y-3" {...testProps}>
        {header}
        <CollapsibleContent className="space-y-3">{children}</CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** Saves a server through the iOS app's own editor; see `nativeTokenEntry`. */
export type NativeTokenEntry = (input: { address?: string }) => Promise<ConnectionList>;

/**
 * The iOS app's own server editor, for a form whose token belongs to another
 * machine: the user types it natively, so the page of the server the app is
 * showing never sees it (docs/architecture/renderer-security.md, iOS app).
 * Null on the desktop, in a browser and in iOS apps that predate it, which
 * keep the form's own token field.
 */
export function nativeTokenEntry(api: ConnectionsApi | null): NativeTokenEntry | null {
  const save = api?.connectInNativeEditor;
  return save ? (input) => save.call(api, input) : null;
}

/** Stands in for a token field when the iOS app takes the token itself. */
export function NativeTokenNote({ children }: { children?: ReactNode }) {
  return (
    <p
      className="flex items-start gap-2 rounded-md border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs leading-relaxed text-zinc-400"
      data-testid="native-token-note"
    >
      <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
      <span>
        {children ??
          "You enter the gateway token in the app’s own editor next, so this page never sees it."}
      </span>
    </p>
  );
}
