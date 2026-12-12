import { useRef, type ReactNode } from "react";
import { useReorderAnimation } from "@/hooks/useReorderAnimation";

/**
 * One entry of a sidebar list whose order the list decides (the projects and
 * repositories under "Most recent"): when its `position` changes it slides
 * from its old place to its new one (`useReorderAnimation`).
 *
 * The movement is on this wrapper, not on the sortable node inside it, so it
 * never fights the drag library's own transform. `animate` is off while the
 * list is ordered by hand, whose drops the drag library already animates.
 */
export function ReorderAnimatedItem({
  position,
  animate,
  children,
}: {
  /** The entry's index in its list. */
  position: number;
  animate: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useReorderAnimation(ref, position, animate);
  return (
    <div ref={ref} data-reorder-item="">
      {children}
    </div>
  );
}
