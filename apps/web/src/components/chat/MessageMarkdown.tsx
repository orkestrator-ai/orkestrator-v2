import { armPullRequestFallback } from "@/lib/pull-request-load-fallback";
import { useNodeScope } from "@/lib/node-scope/providers";
import { createLogger, formatLogError } from "@/lib/logger";
import {
  Children,
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { jsxs } from "react/jsx-runtime";
import { CheckSquare, Square } from "lucide-react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import type { PluggableList } from "unified";
import { toast } from "sonner";
import { useOptionalTerminalContext } from "@/contexts";
import { openInBrowser } from "@/lib/backend";
import { showPageAddress } from "@/lib/open-page";
import { openEnvironmentLink } from "@/lib/open-environment-link";
import {
  hasEnvironmentLinkScheme,
  parseEnvironmentLink,
} from "@orkestrator/protocol/environment-links";
import { openLinkExternally } from "@/lib/preview-link-external";
import { parseLocalFileLinkTarget } from "@/lib/chat/file-url";
import { PREVIEW_LINK_GESTURE } from "@/lib/preview-service-display";
import {
  getTerminalLinkTarget,
  isLoopbackUrl,
  requestTerminalBrowserTab,
} from "@/lib/terminal-links";
import { PreviewLinkSourceContext } from "./link-source-context";
import { usePullRequestOpener } from "@/lib/pull-request-opener";
import { useCoordinatorPullRequestLink } from "@/lib/coordinator-pull-request-watch";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import {
  blockMarkdownPlugins,
  INLINE_MARKDOWN_ELEMENTS,
  INLINE_PLUGINS,
  MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS,
  MAX_INLINE_MARKDOWN_RENDER_CHARACTERS,
  markdownRenderSource,
  markdownUrlTransform,
} from "@/lib/chat/rich-markdown/markdown-plugins";
import {
  RichMarkdownRenderContext,
  type RichMarkdownRenderState,
} from "@/lib/chat/rich-markdown/render-context";
import { copyRichText } from "@/lib/chat/rich-markdown/clipboard";
import {
  IncrementalMarkdownCache,
  remarkParseRange,
} from "@/lib/chat/rich-markdown/incremental-parse";
import { SourceViewerDialog } from "@/components/chat/rich/CodeBlockViewer";
import { cn } from "@/lib/utils";
import { parsedMarkdownCache } from "@/lib/chat/rich-render-cache";

const log = createLogger("web.chat");

export {
  MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS,
  MAX_INLINE_MARKDOWN_RENDER_CHARACTERS,
  markdownRenderSource,
};
export type { MarkdownRenderSource } from "@/lib/chat/rich-markdown/markdown-plugins";

/*
 * Inline code is tinted rather than grey. Almost every inline span in a
 * transcript is a path, a filename or a flag, and a grey chip on a grey surface
 * made those disappear into the prose around them.
 *
 * The trailing `pre code` reset is load-bearing: the `prose-code:` variant
 * matches *every* `code`, including the one inside a fenced block, so without
 * it a code block would be painted blue chip-by-chip on top of its own surface.
 */
const DEFAULT_MARKDOWN_CLASSNAME =
  "text-sm text-foreground leading-relaxed prose prose-sm dark:prose-invert max-w-none prose-p:my-2 prose-headings:my-3 prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-pre:my-2 prose-code:text-xs prose-code:font-normal prose-code:text-blue-300 prose-code:bg-primary/12 prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded-md prose-code:before:content-none prose-code:after:content-none prose-pre:bg-muted prose-pre:p-3 prose-pre:rounded-md prose-table:text-xs prose-table:my-2 [&_pre_code]:bg-transparent [&_pre_code]:px-0 [&_pre_code]:py-0 [&_pre_code]:text-foreground";

const INLINE_MARKDOWN_COMPONENTS: Components = {
  // The preview sits inside a button, whose content must remain phrasing
  // content. Keep Markdown's paragraph parsing without emitting a block-level
  // <p>; links are replaced with noninteractive phrasing below.
  p: ({ children }) => <>{children}</>,
  // Links cannot remain interactive inside the preview's button. Unlike
  // unwrapDisallowed, this also keeps an empty-label link visible by falling
  // back to its destination (or its literal empty-label marker).
  a: ({ children, href }) => <>{Children.count(children) > 0 ? children : href || "[]"}</>,
};

interface TaskListCheckboxProps {
  checked?: boolean;
}

function TaskListCheckbox({ checked }: TaskListCheckboxProps) {
  return (
    <span
      aria-hidden="true"
      data-task-list-checkbox="true"
      data-state={checked ? "checked" : "unchecked"}
      className="hidden"
    />
  );
}

function isTaskListCheckbox(child: ReactNode): child is ReactElement<TaskListCheckboxProps> {
  return isValidElement(child) && child.type === TaskListCheckbox;
}

function MarkdownList({ className, children, ...props }: HTMLAttributes<HTMLUListElement>) {
  const isTaskList = className?.includes("contains-task-list");

  return (
    <ul className={cn(className, isTaskList && "list-none space-y-1 pl-0")} {...props}>
      {children}
    </ul>
  );
}

function MarkdownListItem({ className, children, ...props }: HTMLAttributes<HTMLLIElement>) {
  const childNodes = Children.toArray(children);
  const checkbox = childNodes.find(isTaskListCheckbox);

  if (!checkbox) {
    return (
      <li className={className} {...props}>
        {children}
      </li>
    );
  }

  const checked = Boolean(checkbox.props.checked);
  const content = childNodes.filter((child) => {
    if (isTaskListCheckbox(child)) {
      return false;
    }

    return typeof child !== "string" || child.trim().length > 0;
  });

  return (
    <li className={cn("my-1 flex list-none items-start gap-2", className)} {...props}>
      {checked ? (
        <CheckSquare
          aria-hidden="true"
          data-task-list-icon="true"
          data-state="checked"
          className="mt-0.5 h-4 w-4 shrink-0 text-success"
        />
      ) : (
        <Square
          aria-hidden="true"
          data-task-list-icon="true"
          data-state="unchecked"
          className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
        />
      )}
      <div
        className={cn(
          "min-w-0 flex-1 [&>p]:my-0 [&_ol]:mt-1 [&_ul]:mt-1",
          checked ? "text-muted-foreground line-through" : "text-foreground",
        )}
      >
        {content}
      </div>
    </li>
  );
}

const LINK_CLASS_NAME = "cursor-pointer text-blue-300 hover:underline";

/** Whether a link's children show anything: text, or an image. */
function hasLinkContent(children: ReactNode): boolean {
  return Children.toArray(children).some((child) => {
    if (typeof child === "string") return child.trim().length > 0;
    if (!isValidElement<{ children?: ReactNode; alt?: string; src?: string }>(child)) return true;
    const { alt, src } = child.props;
    return Boolean(alt?.trim() || src) || hasLinkContent(child.props.children);
  });
}

/**
 * A reference to an environment (`@orkestrator/protocol/environment-links`).
 * The anchor carries no `href`: a middle click, a drag or the browser's own
 * link menu would otherwise take the address outside the app. An address that
 * does not parse has nothing to open and is shown as plain text.
 */
function EnvironmentLink({
  href,
  children,
  className,
  onClick,
  node: _node,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps & { href: string }) {
  const target = parseEnvironmentLink(href);
  if (!target) return <span className={className}>{children}</span>;
  const label = target.tabId ? "Open this environment on the linked tab" : "Open this environment";
  const named = hasLinkContent(children);
  return (
    <a
      {...props}
      // Not the author's own title: this one always says what the link does.
      title={label}
      role="link"
      tabIndex={0}
      data-environment-link="true"
      className={cn(LINK_CLASS_NAME, className)}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        event.preventDefault();
        openEnvironmentLink(target);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.repeat) return;
        event.preventDefault();
        event.currentTarget.click();
      }}
    >
      {named ? children : label}
    </a>
  );
}

export function MarkdownLink(props: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) {
  const { href } = props;
  return href && hasEnvironmentLinkScheme(href) ? (
    <EnvironmentLink {...props} href={href} />
  ) : (
    <ExternalMarkdownLink {...props} />
  );
}

function ExternalMarkdownLink({
  href,
  children,
  className,
  onClick,
  // react-markdown passes its hast node; it is not a DOM attribute.
  node: _node,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) {
  const createFileTab = useOptionalTerminalContext()?.createFileTab;
  const openPullRequest = usePullRequestOpener();
  const linkSource = useContext(PreviewLinkSourceContext);
  // The node of the transcript this link is in: its environment and services.
  const linkScope = useNodeScope();
  // Inside a coordinator, a pull request link on screen is watched for status changes.
  const notePullRequestOpened = useCoordinatorPullRequestLink(href);
  // The explicit gesture opens a preview tab. On remote desktop connections,
  // plain clicks use the service transport, or a preview tab for unresolved ports.
  const previewable = Boolean(linkSource && href && isLoopbackUrl(href));
  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (event.defaultPrevented) return;

      event.preventDefault();
      if (!href) return;

      const fileTarget = parseLocalFileLinkTarget(href);
      if (fileTarget) {
        if (createFileTab) {
          if (fileTarget.lineNumber) {
            createFileTab(fileTarget.filePath, {
              lineNumber: fileTarget.lineNumber,
              ...(fileTarget.columnNumber !== undefined
                ? { columnNumber: fileTarget.columnNumber }
                : {}),
            });
          } else {
            createFileTab(fileTarget.filePath);
          }
        } else {
          toast.info("Start or open the environment to view this file", {
            description:
              "Workspace file links are available while the environment is active and running.",
          });
        }
        return;
      }

      // An agent's loopback link resolves in the agent's environment, like a
      // terminal link: a container's localhost:3000 is its own port 3000.
      if (previewable && linkSource && getTerminalLinkTarget(event.nativeEvent) === "browser-tab") {
        requestTerminalBrowserTab({
          environmentId: linkSource.environmentId,
          sourceTabId: linkSource.tabId,
          url: href,
          origin: "agent",
        });
        return;
      }

      // Pull request links open in the app; Cmd/Ctrl-click opens GitHub.
      notePullRequestOpened();
      const pullRequest = event.metaKey || event.ctrlKey ? null : parseGitHubPullRequestLink(href);
      if (pullRequest && openPullRequest(pullRequest, pullRequest.view)) {
        armPullRequestFallback(pullRequest, href);
        return;
      }

      const opened =
        previewable && linkSource
          ? openLinkExternally({
              environmentId: linkSource.environmentId,
              sourceTabId: linkSource.tabId,
              url: href,
              origin: "agent",
              scope: linkScope,
            })
          : openInBrowser(href);
      void opened.catch((error) => {
        log.error("message.link-open-failed", { error: formatLogError(error) });
        showPageAddress(href);
      });
    },
    [
      createFileTab,
      href,
      linkScope,
      linkSource,
      notePullRequestOpened,
      onClick,
      openPullRequest,
      previewable,
    ],
  );

  return (
    <a
      {...(previewable ? { title: `${PREVIEW_LINK_GESTURE} opens a preview tab` } : {})}
      {...props}
      href={href}
      className={cn(LINK_CLASS_NAME, className)}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}

export const DEFAULT_COMPONENTS: Components = {
  a: MarkdownLink,
  input: TaskListCheckbox,
  li: MarkdownListItem,
  ul: MarkdownList,
};

interface MessageMarkdownProps {
  content: string;
  components?: Components;
  className?: string;
  /** When false, single newlines are NOT converted to <br>. Defaults to true. */
  enableBreaks?: boolean;
  /**
   * Enables the rich transcript pipeline (code blocks, diagrams, callouts,
   * disclosures, tables) and names the stable source part its blocks belong
   * to. Callers pass the matching rich `components` map.
   */
  richPartId?: string;
  /** The part's text is still streaming (display hint for rich blocks). */
  live?: boolean;
  /**
   * Replaces the block plugin list chosen from `enableBreaks`/`richPartId`.
   * Must be a hoisted constant, for the same memoization reason as
   * `components`.
   */
  remarkPlugins?: PluggableList;
}

/** Render Markdown phrasing without introducing block or interactive nodes. */
export const InlineMessageMarkdown = memo(function InlineMessageMarkdown({
  content,
  className,
}: Pick<MessageMarkdownProps, "content" | "className">) {
  const renderSource = useMemo(
    () => markdownRenderSource(content, MAX_INLINE_MARKDOWN_RENDER_CHARACTERS),
    [content],
  );
  return (
    <span
      className={cn(
        "[&_strong]:font-semibold [&_em]:italic [&_del]:line-through",
        "[&_code]:font-mono [&_code]:rounded-md [&_code]:bg-primary/12 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-blue-300",
        className,
      )}
    >
      <Markdown
        remarkPlugins={INLINE_PLUGINS}
        allowedElements={INLINE_MARKDOWN_ELEMENTS}
        unwrapDisallowed
        components={INLINE_MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {renderSource.source}
      </Markdown>
      {renderSource.omittedCharacters > 0 ? (
        <span data-markdown-truncated="true" className="text-muted-foreground">
          {" "}
          … [{renderSource.omittedCharacters} additional characters omitted]
        </span>
      ) : null}
    </span>
  );
});

/**
 * Memoized: a streaming turn re-renders its whole message roughly ten times a
 * second, and every render would otherwise re-run remark over *every* block —
 * including the ones that finished streaming minutes ago. remark costs ~10ms
 * for a 9KB block, so a handful of completed blocks alone can burn a large
 * fraction of a core on output that cannot have changed.
 *
 * Memoizing on `content` is only sound because callers pass a stable
 * `components` map (`markdownComponents` in NativeMessage is module-level).
 * An inline object literal there would defeat this silently, so keep those
 * maps hoisted out of render.
 */
/**
 * One merged component map per caller map, so the parsed-markdown cache sees
 * the same options object on every mount (callers pass hoisted maps).
 */
const mergedComponentMaps = new WeakMap<Components, Components>();

function mergedMarkdownComponents(components: Components | undefined): Components {
  if (!components) return DEFAULT_COMPONENTS;
  let merged = mergedComponentMaps.get(components);
  if (!merged) {
    merged = { ...DEFAULT_COMPONENTS, ...components };
    mergedComponentMaps.set(components, merged);
  }
  return merged;
}

/** A settled block's element tree, from the shared parsed-markdown lane when it has it. */
function parseSettledMarkdown(
  source: string,
  plugins: PluggableList,
  components: Components,
): ReactElement {
  const key = parsedMarkdownCache.key(source, plugins, components);
  const cached = parsedMarkdownCache.get<ReactElement>(key);
  if (cached) return cached;
  const parsed = Markdown({
    components,
    urlTransform: markdownUrlTransform,
    children: source,
    remarkPlugins: plugins,
  });
  parsedMarkdownCache.storeParse(key, source, parsed);
  return parsed;
}

/** The children of the fragment `Markdown` returns. */
function renderedBlocks(fragment: ReactElement): readonly ReactNode[] {
  const { children } = fragment.props as { children?: ReactNode };
  if (children === undefined) return [];
  return Array.isArray(children) ? (children as ReactNode[]) : [children];
}

export const MessageMarkdown = memo(function MessageMarkdown({
  content,
  components,
  className,
  enableBreaks = true,
  richPartId,
  live = false,
  remarkPlugins: pluginOverride,
}: MessageMarkdownProps) {
  const renderSource = useMemo(
    () => markdownRenderSource(content, MAX_BLOCK_MARKDOWN_RENDER_CHARACTERS),
    [content],
  );
  const rich = richPartId !== undefined;
  const clipped = renderSource.omittedCharacters > 0;
  const plugins = useMemo(
    () => pluginOverride ?? blockMarkdownPlugins({ rich, enableBreaks, clipped }),
    [pluginOverride, rich, enableBreaks, clipped],
  );
  const mergedComponents = useMemo(() => mergedMarkdownComponents(components), [components]);
  // While the part streams, the completed prefix's elements are rendered once
  // and reused; only the tail goes through the pipeline per update. The final
  // (non-live) render always runs in full. A new configuration gets a fresh cache.
  const incremental = useMemo(
    () => new IncrementalMarkdownCache([plugins, mergedComponents]),
    [plugins, mergedComponents],
  );
  useEffect(() => {
    if (!live) incremental.reset();
  }, [incremental, live]);
  // The original is kept separately from the bounded slice it renders.
  const richState = useMemo<RichMarkdownRenderState | null>(
    () =>
      rich
        ? {
            partId: richPartId,
            clipped,
            omittedCharacters: renderSource.omittedCharacters,
            live,
            renderedSource: renderSource.source,
            fullSource: content,
          }
        : null,
    [rich, richPartId, clipped, renderSource, live, content],
  );

  // Called rather than mounted, so a live render and the final one are the same
  // fragment of the same keyed blocks, and the final one updates them in place.
  const options = { components: mergedComponents, urlTransform: markdownUrlTransform };
  // Settled text is parsed once per source and configuration, across mounts:
  // a row scrolled out of the virtual window and back reuses the parse.
  const settled = useMemo(
    () => (live ? null : parseSettledMarkdown(renderSource.source, plugins, mergedComponents)),
    [live, renderSource.source, plugins, mergedComponents],
  );
  const markdown =
    settled ??
    jsxs(Fragment, {
      children: incremental.render(renderSource.source, (range) =>
        renderedBlocks(
          Markdown({
            ...options,
            children: renderSource.source,
            remarkPlugins: [[remarkParseRange, range], ...plugins],
          }),
        ),
      ),
    });

  return (
    <div className={cn(DEFAULT_MARKDOWN_CLASSNAME, className)}>
      {richState ? (
        <RichMarkdownRenderContext value={richState}>{markdown}</RichMarkdownRenderContext>
      ) : (
        markdown
      )}
      {clipped ? (
        <MarkdownOmissionNotice
          omittedCharacters={renderSource.omittedCharacters}
          fullSource={rich ? content : null}
        />
      ) : null}
    </div>
  );
});

/**
 * The parser-cap notice. Chrome, not content: find and copy skip it. Rich
 * renders also offer the exact full source, which the cap never altered.
 */
function MarkdownOmissionNotice({
  omittedCharacters,
  fullSource,
}: {
  omittedCharacters: number;
  fullSource: string | null;
}) {
  const [viewerOpen, setViewerOpen] = useState(false);
  return (
    <div
      data-markdown-truncated="true"
      data-rich-chrome="true"
      className="not-prose mt-2 flex select-none flex-wrap items-center gap-x-3 gap-y-1 text-xs italic text-muted-foreground"
    >
      <span>
        {omittedCharacters} additional characters omitted from this rendered view to keep it
        responsive.
      </span>
      {fullSource !== null ? (
        <>
          <button
            type="button"
            className="not-italic underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => void copyRichText(fullSource, "full source")}
          >
            Copy full source
          </button>
          <button
            type="button"
            className="not-italic underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => setViewerOpen(true)}
          >
            Open full source
          </button>
          {viewerOpen ? (
            <SourceViewerDialog
              open={viewerOpen}
              onOpenChange={setViewerOpen}
              title="Full message source"
              source={fullSource}
              copyLabel="full source"
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
