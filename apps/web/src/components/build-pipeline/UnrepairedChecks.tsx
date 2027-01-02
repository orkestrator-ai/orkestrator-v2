import { unrepairedChecks, type ChangeTestState } from "@orkestrator/protocol/change-tests";
import { NOT_READY_TO_MERGE } from "@orkestrator/protocol/test-gaps";
import { cn } from "@/lib/utils";

/**
 * The checks the change still makes fail, with the error, in a build that went on
 * because no Fix was left for them. Its pull request is not ready until they pass.
 */
export function UnrepairedChecks({
  state,
  className,
}: {
  state: ChangeTestState;
  className?: string;
}) {
  const checks = unrepairedChecks(state);
  if (checks.length === 0) return null;
  return (
    <section aria-label={NOT_READY_TO_MERGE} className={cn("text-xs leading-5", className)}>
      <h3 className="font-semibold text-failure">{NOT_READY_TO_MERGE}</h3>
      <ul className="mt-1 space-y-1.5">
        {checks.map(({ id, target, detail }) => (
          <li key={id}>
            <code className="block break-all">{target}</code>
            <p>Still fails because of this change.</p>
            {detail ? <p className="break-words text-muted-foreground">{detail}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
