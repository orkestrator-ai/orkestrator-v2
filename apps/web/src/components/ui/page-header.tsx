import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Page and section headings share the same action and overflow behaviour. */
export function PageHeader({
  title,
  icon,
  description,
  actions,
  count,
  size = "page",
}: {
  title: ReactNode;
  icon?: ReactNode;
  description?: string;
  actions?: ReactNode;
  count?: ReactNode;
  size?: "page" | "section";
}) {
  const Heading = size === "page" ? "h2" : "h3";
  const Container = size === "page" ? "header" : "div";
  return (
    <Container className="min-w-0 shrink-0">
      <div className={cn("flex min-h-8 min-w-0 items-center gap-2", size === "page" && "gap-x-3")}>
        {icon && (
          <span
            aria-hidden
            className={cn(
              "shrink-0 text-primary",
              size === "page" &&
                "grid size-9 place-items-center rounded-xl bg-primary/15 [&_svg]:size-5",
            )}
          >
            {icon}
          </span>
        )}
        <Heading
          className={cn(
            "min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]",
            size === "page" ? "line-clamp-2 text-xl tracking-tight" : "truncate text-sm",
          )}
          title={typeof title === "string" ? title : undefined}
        >
          {title}
        </Heading>
        {count != null && (
          <div className="shrink-0 rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground tabular-nums">
            {count}
          </div>
        )}
        {actions && (
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
            {actions}
          </div>
        )}
      </div>
      {description && (
        <p className="mt-3 line-clamp-3 max-w-2xl text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {description}
        </p>
      )}
    </Container>
  );
}
