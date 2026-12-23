import { useEffect, useRef } from "react";
import { Box, Folder, GitFork, Monitor } from "lucide-react";
import {
  directoryMentionDetail,
  mentionCandidateKey,
  mentionLabel,
} from "@/lib/chat/environment-mentions";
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
  homeDirectory?: boolean;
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
  homeDirectory,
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

  const projects = files.filter((file) => file.project);
  const environments = files.filter((file) => file.environment);
  const machines = files.filter((file) => file.machine);
  const workspaceFiles = files.filter(
    (file) => !file.environment && !file.project && !file.machine,
  );
  const directoryCount = projects.length + environments.length + machines.length;
  const hasDirectoryEntries = directoryCount > 0;
  const showsProjects = homeDirectory || projects.length > 0;
  const kinds = [
    showsProjects && "project",
    (showsProjects || environments.length > 0) && "environment",
    machines.length > 0 && "machine",
    "file",
  ].filter((kind) => kind !== false);
  const suggestions = `${kinds.join(", ")} and folder suggestions`;
  const suggestionsLabel = suggestions.charAt(0).toUpperCase() + suggestions.slice(1);
  // The search puts machines first when one is the best match for the query.
  const machinesFirst = files[0]?.machine !== undefined;

  const renderOption = (file: FileCandidate, index: number) => {
    const isSelected = index === selectedIndex;
    const { project, environment, machine } = file;
    // Machines, branch and, where two rows would read the same, a short id.
    const directoryDetail = directoryMentionDetail(file);
    const lastSlashIndex = file.relativePath.lastIndexOf("/");
    const detail = environment
      ? [environment.branch, environment.nodeName].filter(Boolean).join(" · ")
      : lastSlashIndex >= 0
        ? file.relativePath.slice(0, lastSlashIndex)
        : "";

    return (
      <button
        key={mentionCandidateKey(file)}
        ref={isSelected ? selectedRef : undefined}
        role="option"
        aria-selected={isSelected}
        aria-label={mentionLabel(file)}
        data-mention-kind={
          project ? "project" : environment ? "environment" : machine ? "machine" : "file"
        }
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
        {project ? (
          <GitFork className="h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
        ) : environment ? (
          <Box
            className="h-4 w-4 shrink-0 text-emerald-500 dark:text-emerald-400"
            aria-hidden="true"
          />
        ) : machine ? (
          <Monitor className="h-4 w-4 shrink-0 text-violet-400" aria-hidden="true" />
        ) : file.isDirectory ? (
          <Folder
            className="h-4 w-4 shrink-0 text-amber-500 dark:text-amber-400"
            aria-hidden="true"
          />
        ) : (
          <FileIcon filename={file.filename} className="h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        {directoryDetail ? (
          <span className="min-w-0 text-left [overflow-wrap:anywhere]">
            <span className="block font-medium">{file.filename}</span>
            <span className="block text-xs text-muted-foreground">{directoryDetail}</span>
          </span>
        ) : (
          <>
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
          </>
        )}
      </button>
    );
  };

  // Keep the same offsets as the flat search results used by the keyboard.
  const section = (title: string, rows: FileCandidate[], offset: number) =>
    rows.length > 0 && (
      <>
        <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground" aria-hidden="true">
          {title}
        </div>
        {rows.map((row, index) => renderOption(row, offset + index))}
      </>
    );

  const showFiles = !onRetry && !loading && workspaceFiles.length > 0;
  return (
    <div
      ref={setMenuRef}
      role={onRetry ? "group" : "listbox"}
      aria-label={onRetry ? "Mention suggestions" : suggestionsLabel}
      aria-busy={loading || undefined}
      data-side={side}
      data-home-mentions={homeDirectory || undefined}
      className={cn(
        "absolute z-50 w-full min-w-0 overflow-y-auto overscroll-contain rounded-xl border border-zinc-700/70 bg-zinc-900/95 shadow-[0_18px_48px_rgba(0,0,0,0.42)] backdrop-blur-sm sm:w-96",
        "animate-in fade-in-0 zoom-in-95",
      )}
      style={style}
    >
      {(!onRetry || hasDirectoryEntries) && (
        <div
          role={onRetry ? "listbox" : undefined}
          aria-label={onRetry ? suggestionsLabel : undefined}
          className={cn((hasDirectoryEntries || showFiles) && "p-1", onRetry && "pb-0")}
        >
          {machinesFirst && section("Machines", machines, 0)}
          {section("Projects", projects, machinesFirst ? machines.length : 0)}
          {section(
            "Environments",
            environments,
            projects.length + (machinesFirst ? machines.length : 0),
          )}
          {!machinesFirst && section("Machines", machines, projects.length + environments.length)}
          {showFiles
            ? section("Files & Folders", workspaceFiles, directoryCount)
            : !onRetry &&
              (!homeDirectory || !hasDirectoryEntries || loading) && (
                <div
                  className={cn(
                    "text-muted-foreground",
                    hasDirectoryEntries ? "px-2 py-1.5 text-xs" : "p-3 text-center text-sm",
                  )}
                  aria-hidden={loading || undefined}
                  role={!hasDirectoryEntries && !loading ? "status" : undefined}
                >
                  {loading
                    ? LOADING_MESSAGE
                    : homeDirectory
                      ? "No matching projects, environments, machines, files or folders"
                      : "No files or folders found"}
                </div>
              )}
        </div>
      )}
      {onRetry && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
          <span role="status" className="text-sm text-failure">
            Couldn’t load workspace files
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 max-sm:h-10"
            onMouseDown={(event) => event.preventDefault()}
            // Enter picks the highlighted suggestion when one is available.
            title={hasDirectoryEntries ? "Retry" : "Retry (Enter)"}
            onClick={onRetry}
          >
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}
