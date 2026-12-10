import { useEffect, useRef, type ReactNode } from "react";
import { Box, Folder } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { FileIcon } from "@/components/files-panel/FileIcon";
import { useViewportBoundedMenu } from "@/hooks/useViewportBoundedMenu";
import type { FileCandidate } from "@/types";

/** Tallest the menu grows when the viewport has room (Tailwind `max-h-96`). */
const PREFERRED_MAX_HEIGHT_PX = 384;
const LOADING_MESSAGE = "Loading workspace files…";

interface FileMentionMenuProps {
  files: FileCandidate[];
  loading?: boolean;
  onRetry?: () => void;
  selectedIndex: number;
  onSelect: (file: FileCandidate) => void;
  onClose: () => void;
}

export function FileMentionMenu({
  open = true,
  ...props
}: FileMentionMenuProps & { open?: boolean }) {
  return (
    <>
      {/* Keep this mounted so opening a busy listbox updates an existing live region. */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {open && props.loading ? LOADING_MESSAGE : ""}
      </div>
      {open && <FileMentionPopup {...props} />}
    </>
  );
}

function FileMentionPopup({
  files,
  loading,
  onRetry,
  selectedIndex,
  onSelect,
  onClose,
}: FileMentionMenuProps) {
  const { menuRef, setMenuRef, style, side } =
    useViewportBoundedMenu<HTMLDivElement>(PREFERRED_MAX_HEIGHT_PX);
  const selectedRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({
      block: "nearest",
      behavior: "smooth",
    });
  }, [loading, selectedIndex]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [menuRef, onClose]);

  const hasEnvironments = files.some((file) => file.environment);

  // Height is bounded by the visible viewport so the list scrolls rather than
  // running off-screen on mobile, where the keyboard leaves little room.
  function renderShell(children: ReactNode) {
    return (
      <div
        ref={setMenuRef}
        role={onRetry ? "group" : "listbox"}
        aria-label={
          hasEnvironments
            ? "Environment, file and folder suggestions"
            : "File and folder suggestions"
        }
        aria-busy={loading || undefined}
        data-side={side}
        className={cn(
          "absolute z-50 w-full min-w-0 overflow-y-auto overscroll-contain rounded-xl border border-zinc-700/70 bg-zinc-900/95 shadow-[0_18px_48px_rgba(0,0,0,0.42)] backdrop-blur-sm sm:w-96",
          "animate-in fade-in-0 zoom-in-95",
        )}
        style={style}
      >
        {children}
      </div>
    );
  }

  const environments = files.filter((file) => file.environment);
  const workspaceFiles = files.filter((file) => !file.environment);
  const renderOption = (file: FileCandidate, index: number) => {
    const isSelected = index === selectedIndex;
    const environment = file.environment;
    const lastSlashIndex = file.relativePath.lastIndexOf("/");
    const detail = environment
      ? (environment.branch ?? "")
      : lastSlashIndex >= 0
        ? file.relativePath.slice(0, lastSlashIndex)
        : "";

    return (
      <button
        key={environment ? `environment:${environment.id}` : file.relativePath}
        ref={isSelected ? selectedRef : undefined}
        role="option"
        aria-selected={isSelected}
        aria-label={environment ? `Environment ${environment.name}` : undefined}
        data-mention-kind={environment ? "environment" : "file"}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          onSelect(file);
        }}
        onClick={(event) => {
          event.preventDefault();
          if (event.detail === 0) {
            onSelect(file);
          }
        }}
        className={cn(
          "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm transition-colors",
          isSelected
            ? "bg-zinc-800/80 text-foreground"
            : "hover:bg-zinc-800/70 hover:text-foreground",
        )}
      >
        {environment ? (
          <Box
            className="h-4 w-4 shrink-0 text-emerald-500 dark:text-emerald-400"
            aria-hidden="true"
          />
        ) : file.isDirectory ? (
          <Folder
            className="h-4 w-4 shrink-0 text-amber-500 dark:text-amber-400"
            aria-hidden="true"
          />
        ) : (
          <FileIcon filename={file.filename} className="h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate font-medium">{file.filename}</span>
        {detail && (
          <span
            className={cn(
              "ml-auto max-w-[160px] truncate text-xs",
              isSelected ? "text-primary-foreground/80" : "text-muted-foreground",
            )}
          >
            {detail}
          </span>
        )}
      </button>
    );
  };

  // Environments come first in `files`, so their indices are the menu's.
  const environmentSection =
    environments.length > 0 ? (
      <>
        <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground" aria-hidden="true">
          Environments
        </div>
        {environments.map((file, index) => renderOption(file, index))}
      </>
    ) : null;

  if (onRetry) {
    return renderShell(
      <>
        {environmentSection ? <div className="p-1 pb-0">{environmentSection}</div> : null}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
          <span role="status" className="text-sm text-failure">
            Couldn’t load workspace files
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 max-sm:h-10"
            onMouseDown={(event) => event.preventDefault()}
            // With environments listed, Enter picks the highlighted one.
            title={environmentSection ? "Retry" : "Retry (Enter)"}
            onClick={onRetry}
          >
            Retry
          </Button>
        </div>
      </>,
    );
  }

  if (environments.length > 0 && (loading || workspaceFiles.length === 0)) {
    return renderShell(
      <div className="p-1">
        {environmentSection}
        <div
          className="px-2 py-1.5 text-xs text-muted-foreground"
          aria-hidden={loading || undefined}
        >
          {loading ? LOADING_MESSAGE : "No files or folders found"}
        </div>
      </div>,
    );
  }

  if (loading || files.length === 0) {
    return renderShell(
      <div
        className="p-3 text-center text-sm text-muted-foreground"
        aria-hidden={loading || undefined}
        role={loading ? undefined : "status"}
      >
        {loading ? LOADING_MESSAGE : "No files or folders found"}
      </div>,
    );
  }

  return renderShell(
    <div className="p-1">
      {environmentSection}
      <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground" aria-hidden="true">
        Files & Folders
      </div>
      {workspaceFiles.map((file, index) => renderOption(file, environments.length + index))}
    </div>,
  );
}
