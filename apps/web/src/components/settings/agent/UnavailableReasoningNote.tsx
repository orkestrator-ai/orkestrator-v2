import { effortLabel } from "@/lib/agent-launch";

/**
 * Says that a saved reasoning level is not offered by the selected model. The
 * picker no longer lists it, because a launch would drop it; the level itself
 * stays saved so a catalogue refresh that restores support selects it again.
 */
export function UnavailableReasoningNote({
  effort,
  modelName,
  className,
}: {
  effort: string | undefined;
  modelName: string | undefined;
  className?: string;
}) {
  if (!effort) return null;
  return (
    <p className={className ?? "text-xs text-amber-300"} data-reasoning-unavailable={effort}>
      {effortLabel(effort)} reasoning is saved, but {modelName ?? "this model"} does not offer it,
      so launches use the model default. It stays saved; pick another level to replace it.
    </p>
  );
}
