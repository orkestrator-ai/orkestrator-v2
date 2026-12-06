import { Eye } from "lucide-react";

/**
 * Multi Review's icon: two overlapping eyes. Kept apart from the launch
 * dialog so the toolbar and tab bar can draw it without loading the dialog.
 */
export function StackedEyes({ className = "size-5" }: { className?: string }) {
  return (
    <span className={`relative inline-block ${className}`} aria-hidden="true">
      <Eye className="absolute left-0 top-0 size-[72%] opacity-45" />
      <Eye className="absolute bottom-0 right-0 size-[72%]" />
    </span>
  );
}
