/**
 * Page-side helpers shared by the capture runtime and the pin resolver.
 *
 * `browserPreviewAnchorKit` is serialized with `Function.prototype.toString`
 * and evaluated inside the preview page, so it must stay self-contained: no
 * imports, no module-level references. Everything it returns is untrusted by
 * Electron main, which revalidates every field.
 *
 * All DOM work is bounded before serialization: visited nodes, children per
 * element, characters, attributes, and wall-clock time. Structural HTML is
 * rebuilt from whitelisted tags and attributes instead of reading `outerHTML`.
 *
 * Same-origin frames are entered through the frame kit it is built with
 * (`browserPreviewAnchorKitSource` composes the two for the page).
 */
import {
  browserPreviewFrameKit,
  type BrowserPreviewFrameKit,
} from "./browser-preview-frame-kit.js";

export function browserPreviewAnchorKit(frameKitFactory: () => BrowserPreviewFrameKit) {
  const frames = frameKitFactory();
  const UI_ATTRIBUTE = "data-orkestrator-annotation-ui";
  const ANCHOR_TEXT_CHARS = 300;
  const QUOTE_CHARS = 1_200;
  const CONTEXT_CHARS = 64;
  const NAME_CHARS = 120;
  const LABEL_NAME_CHARS = 48;
  const MAX_ANCESTORS = 8;
  const MAX_CHILDREN = 400;
  const HTML_CHARS = 6_000;
  const HTML_DEPTH = 8;
  const HTML_NODES = 160;
  const EVIDENCE_TEXT_CHARS = 2_000;
  const ATTRIBUTE_VALUE_CHARS = 300;
  const MAX_EVIDENCE_ATTRIBUTES = 24;
  const MAX_SENSITIVE_RECTS = 32;
  /** The sensitive-field scan reads every element once to find open shadow roots. */
  const SENSITIVE_SCAN_VISITS = 100_000;
  const SENSITIVE_SCAN_MS = 100;
  // `WEB_ANNOTATION_SOURCE_ATTRIBUTES` in the protocol (this kit cannot import).
  const SOURCE_ATTRIBUTE = "data-orkestrator-source";
  const SOURCE_COMPONENT_ATTRIBUTE = "data-orkestrator-component";
  const SOURCE_ROOT_META = "orkestrator-source-root";
  const SOURCE_PRODUCER_META = "orkestrator-source-producer";
  const MAX_SOURCE_HINTS = 4;
  const SOURCE_HINT_DEPTH = 16;
  // `WEB_ANNOTATION_MAX_SHADOW_DEPTH` in the protocol (this kit cannot import).
  const MAX_SHADOW_DEPTH = 8;
  /** Shadow roots the resolver entered, so the pin layer can observe them. */
  const MAX_SEEN_SHADOW_ROOTS = 64;
  /** Hosts the resolver found before their custom element was defined. */
  const MAX_UNDEFINED_HOSTS = 50;
  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "HEAD",
    "META",
    "LINK",
    "TITLE",
    "BASE",
  ]);
  const BLOCK_TAGS = new Set([
    "ADDRESS",
    "ARTICLE",
    "ASIDE",
    "BLOCKQUOTE",
    "BR",
    "DD",
    "DETAILS",
    "DIALOG",
    "DIV",
    "DL",
    "DT",
    "FIELDSET",
    "FIGCAPTION",
    "FIGURE",
    "FOOTER",
    "FORM",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "HEADER",
    "HR",
    "LI",
    "MAIN",
    "NAV",
    "OL",
    "P",
    "PRE",
    "SECTION",
    "SUMMARY",
    "TABLE",
    "TD",
    "TH",
    "TR",
    "UL",
  ]);
  const HTML_DROP_TAGS = new Set([
    "script",
    "style",
    "noscript",
    "template",
    "object",
    "embed",
    "frame",
    "frameset",
    "link",
    "meta",
    "base",
  ]);
  const VOID_TAGS = new Set([
    "area",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "source",
    "track",
    "wbr",
  ]);
  const KNOWN_TAG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
  const TOKEN_PARAMETER =
    /(token|secret|password|passwd|pwd|auth|session|sid|sig|signature|key|credential|jwt|bearer|code|otp|nonce|state|cookie)/i;
  const OPAQUE_VALUE = /^[A-Za-z0-9+/_=.-]{32,}$/;
  const UNSAFE_URL = /^\s*(?:javascript|vbscript|data|file|blob):/i;
  const GENERATED_ID =
    /^:|:$|^(?:radix|headlessui|react-aria|mui|ember|rc-|__)|[0-9a-f]{8,}|\d{4,}/i;
  const SENSITIVE_SELECTOR = [
    'input[type="password" i]',
    'input[autocomplete*="cc-" i]',
    'input[autocomplete*="one-time-code" i]',
    'input[autocomplete*="password" i]',
    "[data-sensitive]",
  ].join(",");
  const STYLE_PROPERTIES = [
    "color",
    "background-color",
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "letter-spacing",
    "text-align",
    "text-decoration",
    "display",
    "position",
    "z-index",
    "box-sizing",
    "width",
    "height",
    "margin",
    "padding",
    "border",
    "border-radius",
    "opacity",
    "visibility",
    "overflow",
    "flex",
    "gap",
    "grid-template-columns",
    "align-items",
    "justify-content",
  ];

  type Rect = { x: number; y: number; width: number; height: number };
  type Budget = { visits: number; deadline: number; exhausted: boolean };
  type Counters = { attributesRemoved: number; valuesMasked: number; urlParametersRemoved: number };
  type Ancestor = {
    tagName: string;
    id: string | null;
    role: string | null;
    testId: string | null;
    name: string | null;
  };
  type Quote = { exact: string; prefix: string; suffix: string };
  type StableId = { kind: "id" | "test-id"; value: string };
  type ShadowHost = { tagName: string; stableId?: StableId; cssPath: string };
  type RootStep =
    | ({ boundary: "shadow" } & ShadowHost)
    | {
        boundary: "frame";
        tagName: "iframe" | "frame";
        stableId?: StableId;
        cssPath: string;
        documentPath: string;
        documentIdentity?: string;
      };
  type Anchor = {
    stableId?: StableId;
    semantic: { tagName: string; role: string | null; name: string | null };
    text: Quote | null;
    ancestors: Ancestor[];
    cssPath: string;
    scope:
      | { kind: "document" }
      | { kind: "shadow"; hosts: ShadowHost[] }
      | { kind: "frame"; path: RootStep[] }
      | { kind: "unsupported"; reason: "iframe" | "shadow-root" | "closed-root" | "cross-origin" };
  };
  /** The tree an anchor's ids, paths and candidates are scoped to. */
  type Root = Document | ShadowRoot;
  /** A boundary between nodes: before a node, after a node, or inside a text node. */
  type Marker =
    | { kind: "enter"; node: Node }
    | { kind: "exit"; node: Node }
    | { kind: "text"; node: Node; offset: number };
  type Resolution = {
    state: "matched" | "missing" | "ambiguous" | "stale" | "unsupported" | "too-complex";
    rule: "stable-id" | "semantic-context" | "structural-path" | "text-quote" | "none";
    candidateCount: number;
    rect: Rect | null;
    element: Element | null;
    range: Range | null;
  };

  const now = (): number =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  const createBudget = (visits: number, milliseconds: number): Budget => ({
    visits,
    deadline: now() + milliseconds,
    exhausted: false,
  });
  const spend = (budget: Budget): boolean => {
    if (budget.exhausted) return false;
    budget.visits -= 1;
    if (budget.visits < 0 || ((budget.visits & 31) === 0 && now() > budget.deadline)) {
      budget.exhausted = true;
      return false;
    }
    return true;
  };
  /** `slice(0, end)` that never leaves half of a UTF-16 surrogate pair. */
  const safeSlice = (value: string, end: number): string => {
    if (end >= value.length) return value;
    const code = value.charCodeAt(end - 1);
    return value.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
  };
  const normalize = (value: string | null | undefined, max: number): string =>
    safeSlice(
      safeSlice(value ?? "", max * 4)
        .replace(/\s+/g, " ")
        .trim(),
      max,
    );
  const sameText = (left: string | null | undefined, right: string | null | undefined): boolean => {
    const a = normalize(left, ANCHOR_TEXT_CHARS).toLowerCase();
    const b = normalize(right, ANCHOR_TEXT_CHARS).toLowerCase();
    return a === b;
  };
  /** Equal, or one contains most of the other: a trailing count or icon text still matches. */
  const similarText = (
    left: string | null | undefined,
    right: string | null | undefined,
  ): boolean => {
    const a = normalize(left, ANCHOR_TEXT_CHARS).toLowerCase();
    const b = normalize(right, ANCHOR_TEXT_CHARS).toLowerCase();
    if (a === b) return true;
    if (!a || !b) return false;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    return longer.includes(shorter) && shorter.length / longer.length >= 0.6;
  };
  const roundRect = (rect: { x: number; y: number; width: number; height: number }): Rect => {
    const round = (value: number) => (Number.isFinite(value) ? Math.round(value * 100) / 100 : 0);
    return {
      x: round(rect.x),
      y: round(rect.y),
      width: Math.max(0, round(rect.width)),
      height: Math.max(0, round(rect.height)),
    };
  };
  /** The document a node belongs to; the top document when it has none. */
  const documentOf = (node: Node | null | undefined): Document =>
    (node && node.nodeType === 9 ? (node as Document) : node?.ownerDocument) ?? document;
  /** Viewport rectangle in the top document, mapped out of same-origin frames. */
  const rectOf = (target: Element | Range): Rect => {
    try {
      const rect = target.getBoundingClientRect();
      const raw = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      const doc = documentOf("startContainer" in target ? target.startContainer : target);
      return roundRect(doc === document ? raw : frames.toTopRect(raw, doc));
    } catch {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
  };
  const isElement = (node: unknown): node is Element =>
    Boolean(node) && (node as Node).nodeType === 1;
  /** `node`'s root when it is an open shadow root, else null. */
  const asShadowRoot = (node: Node | null | undefined): ShadowRoot | null =>
    node && node.nodeType === 11 && isElement((node as ShadowRoot).host)
      ? (node as ShadowRoot)
      : null;
  /** The document or shadow root `element` lives in; a detached element counts as its document. */
  const rootOf = (element: Element): Root => {
    try {
      return asShadowRoot(element.getRootNode()) ?? documentOf(element);
    } catch {
      return documentOf(element);
    }
  };
  /** Its own document's `<html>` or `<body>`: never a target, and skipped when crossing frames. */
  const isDocumentRoot = (element: Element): boolean => {
    const doc = element.ownerDocument;
    return Boolean(doc) && (element === doc.documentElement || element === doc.body);
  };
  /**
   * Parent in the composed tree: a shadow root's top-level elements lead to
   * its host, and a same-origin frame document's `<html>` to its frame.
   */
  const composedParent = (element: Element): Element | null => {
    if (element.parentElement) return element.parentElement;
    const host = asShadowRoot(element.parentNode)?.host;
    if (host) return host;
    const doc = element.ownerDocument;
    return doc && element === doc.documentElement ? frames.frameElementOf(doc) : null;
  };
  /** On the page now: connected, and its document is still shown in its frame chain. */
  const isLive = (node: Node | null | undefined): boolean =>
    Boolean(node?.isConnected) && frames.isLiveDocument(documentOf(node));
  /** The element holding `node`: itself, its parent, or the host of a shadow root's top level. */
  const elementOf = (node: Node | null | undefined): Element | null => {
    if (!node) return null;
    if (isElement(node)) return node;
    return (
      node.parentElement ?? asShadowRoot(node)?.host ?? asShadowRoot(node.parentNode)?.host ?? null
    );
  };
  const composedContains = (ancestor: Element, node: Node): boolean => {
    let current: Element | null = isElement(node) ? node : (node.parentElement ?? null);
    for (let depth = 0; current && depth < 512; depth += 1) {
      if (current === ancestor) return true;
      current = composedParent(current);
    }
    return false;
  };
  const isInspectorNode = (node: Node | null | undefined): boolean => {
    const element = isElement(node) ? node : (node?.parentElement ?? null);
    return Boolean(element?.closest?.(`[${UI_ATTRIBUTE}]`));
  };
  const escapeAttributeValue = (value: string): string =>
    value.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\a ").replace(/\r/g, "\\d ");
  const escapeIdentifier = (value: string): string => {
    const css = (globalThis as { CSS?: { escape?: (value: string) => string } }).CSS;
    if (css && typeof css.escape === "function") return css.escape(value);
    return value
      .replace(/^(\d)/, "\\3$1 ")
      .replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`);
  };
  const countMatches = (selector: string, limit = 2, root: Root = document): number => {
    try {
      const matches = root.querySelectorAll(selector);
      return Math.min(matches.length, limit);
    } catch {
      return limit;
    }
  };
  const escapeHtml = (value: string): string =>
    value.replace(/[&<>"']/g, (character) =>
      character === "&"
        ? "&amp;"
        : character === "<"
          ? "&lt;"
          : character === ">"
            ? "&gt;"
            : character === '"'
              ? "&quot;"
              : "&#39;",
    );

  const inputType = (element: Element): string =>
    (element.getAttribute("type") ?? "text").trim().toLowerCase();

  const isSensitiveElement = (element: Element): boolean => {
    if (element.hasAttribute("data-sensitive")) return true;
    if (element.tagName !== "INPUT") return false;
    if (inputType(element) === "password") return true;
    const autocomplete = (element.getAttribute("autocomplete") ?? "").toLowerCase();
    return (
      autocomplete.includes("cc-") ||
      autocomplete.includes("one-time-code") ||
      autocomplete.includes("password")
    );
  };
  const insideSensitive = (node: Node | null): boolean => {
    let current = elementOf(node);
    for (let depth = 0; current && depth < 64; depth += 1) {
      if (isSensitiveElement(current)) return true;
      current = composedParent(current);
    }
    return false;
  };
  const isHiddenCheaply = (element: Element): boolean =>
    element.hasAttribute("hidden") ||
    (element as HTMLElement).style?.display === "none" ||
    (element.tagName === "INPUT" && inputType(element) === "hidden");
  /** Elements whose descendants never contribute readable page text. */
  const skipsText = (element: Element): boolean =>
    SKIP_TAGS.has(element.tagName) ||
    element.hasAttribute(UI_ATTRIBUTE) ||
    element.tagName === "TEXTAREA" ||
    element.tagName === "INPUT" ||
    element.tagName === "SELECT" ||
    isSensitiveElement(element) ||
    isHiddenCheaply(element);

  /**
   * Walk `root` in document order, splitting text into before/inside/after
   * around two markers. Stops once enough trailing context was read.
   */
  const splitText = (
    root: Node,
    start: Marker | null,
    end: Marker | null,
    limits: { inside: number; context: number },
    budget: Budget,
  ): { before: string; inside: string; after: string; complete: boolean } => {
    const parts = { before: "", inside: "", after: "" };
    let phase: "before" | "inside" | "after" = start ? "before" : "inside";
    const append = (text: string) => {
      if (!text) return;
      if (phase === "before") {
        parts.before += text;
        if (parts.before.length > limits.context * 8) {
          parts.before = parts.before.slice(-limits.context * 4);
        }
      } else if (phase === "inside") {
        if (parts.inside.length < limits.inside * 2)
          parts.inside += text.slice(0, limits.inside * 2);
      } else {
        parts.after += text.slice(0, limits.context * 4);
      }
    };
    const markerIs = (marker: Marker | null, kind: Marker["kind"], node: Node) =>
      Boolean(marker && marker.kind === kind && marker.node === node);
    const advance = (kind: Marker["kind"], node: Node) => {
      if (phase === "before" && markerIs(start, kind, node)) phase = "inside";
      if (phase === "inside" && markerIs(end, kind, node)) phase = "after";
    };
    const stack: Array<{ node: Node; exit: boolean }> = [{ node: root, exit: false }];
    let complete = true;
    while (stack.length > 0) {
      if (phase === "after" && parts.after.length >= limits.context * 2) break;
      if (!end && phase === "inside" && parts.inside.length >= limits.inside * 2) break;
      if (!spend(budget)) {
        complete = false;
        break;
      }
      const item = stack.pop()!;
      const node = item.node;
      if (item.exit) {
        advance("exit", node);
        if (BLOCK_TAGS.has((node as Element).tagName)) append(" ");
        continue;
      }
      advance("enter", node);
      if (node.nodeType === 3) {
        const value = (node.nodeValue ?? "").slice(0, 20_000);
        const startOffset =
          start?.kind === "text" && start.node === node && phase === "before" ? start.offset : -1;
        const endOffset = end?.kind === "text" && end.node === node ? end.offset : -1;
        if (startOffset >= 0) {
          append(value.slice(0, startOffset));
          phase = "inside";
          if (endOffset >= 0) {
            append(value.slice(startOffset, endOffset));
            phase = "after";
            append(value.slice(endOffset));
          } else {
            append(value.slice(startOffset));
          }
        } else if (endOffset >= 0 && phase === "inside") {
          append(value.slice(0, endOffset));
          phase = "after";
          append(value.slice(endOffset));
        } else {
          append(value);
        }
        continue;
      }
      if (!isElement(node)) {
        if (node.nodeType === 9 || node.nodeType === 11) {
          const children = node.childNodes;
          for (let index = Math.min(children.length, MAX_CHILDREN) - 1; index >= 0; index -= 1) {
            stack.push({ node: children[index]!, exit: false });
          }
        }
        continue;
      }
      stack.push({ node, exit: true });
      if (node !== root && skipsText(node)) continue;
      if (node === root && (SKIP_TAGS.has(node.tagName) || isSensitiveElement(node))) continue;
      if (BLOCK_TAGS.has(node.tagName)) append(" ");
      const children = node.childNodes;
      for (let index = Math.min(children.length, MAX_CHILDREN) - 1; index >= 0; index -= 1) {
        stack.push({ node: children[index]!, exit: false });
      }
    }
    return { ...parts, complete };
  };

  const visibleText = (root: Node, max: number, budget: Budget): string =>
    normalize(splitText(root, null, null, { inside: max, context: 0 }, budget).inside, max);

  /**
   * The nearest ancestor that adds text around `node` (at most `levels` up).
   * Keeping context local means a repeated card is described by its own
   * heading, not by its neighbours.
   */
  const contextRoot = (node: Node, levels: number): Node => {
    let current: Element | null = isElement(node) ? node : node.parentElement;
    if (!current) return document.body ?? document.documentElement;
    const own = visibleText(current, 200, createBudget(600, 5));
    for (let level = 0; level < levels; level += 1) {
      const parent: Element | null = current.parentElement;
      if (!parent || parent === parent.ownerDocument.documentElement) break;
      current = parent;
      if (visibleText(current, 200, createBudget(600, 5)) !== own) break;
    }
    return current;
  };

  /**
   * `contextRoot` for a text range, whose context runs on to the top of its
   * shadow root: a root's text map compares the same neighbouring text.
   */
  const rangeContextRoot = (common: Node): Node => {
    const top =
      asShadowRoot(common) ?? (isElement(common) ? null : asShadowRoot(common.parentNode));
    if (top) return top;
    const context = contextRoot(common, 3);
    return asShadowRoot(context.parentNode) ?? context;
  };

  const surrounding = (
    start: Marker,
    end: Marker,
    context: Node,
    insideMax: number,
    budget: Budget,
  ): Quote & { complete: boolean } => {
    const parts = splitText(
      context,
      start,
      end,
      { inside: insideMax, context: CONTEXT_CHARS },
      budget,
    );
    const before = normalize(parts.before.slice(-CONTEXT_CHARS * 4), CONTEXT_CHARS * 4);
    return {
      exact: normalize(parts.inside, insideMax),
      prefix: before.slice(-CONTEXT_CHARS).trimStart(),
      suffix: normalize(parts.after, CONTEXT_CHARS),
      complete: parts.complete,
    };
  };

  const implicitRole = (element: Element): string | null => {
    const explicit = element.getAttribute("role");
    if (explicit && explicit.trim()) return normalize(explicit.trim().split(/\s+/)[0], 100) || null;
    switch (element.tagName) {
      case "A":
      case "AREA":
        return element.hasAttribute("href") ? "link" : null;
      case "BUTTON":
      case "SUMMARY":
        return "button";
      case "INPUT": {
        const type = inputType(element);
        if (["button", "submit", "reset", "image"].includes(type)) return "button";
        if (type === "checkbox" || type === "radio") return type;
        if (type === "range") return "slider";
        if (type === "number") return "spinbutton";
        if (type === "search") return "searchbox";
        if (type === "hidden") return null;
        return element.hasAttribute("list") ? "combobox" : "textbox";
      }
      case "SELECT":
        return element.hasAttribute("multiple") || Number(element.getAttribute("size")) > 1
          ? "listbox"
          : "combobox";
      case "TEXTAREA":
        return "textbox";
      case "IMG":
        return element.getAttribute("alt") === "" ? "presentation" : "img";
      case "H1":
      case "H2":
      case "H3":
      case "H4":
      case "H5":
      case "H6":
        return "heading";
      case "NAV":
        return "navigation";
      case "MAIN":
        return "main";
      case "HEADER":
        return "banner";
      case "FOOTER":
        return "contentinfo";
      case "ASIDE":
        return "complementary";
      case "FORM":
        return "form";
      case "UL":
      case "OL":
        return "list";
      case "LI":
        return "listitem";
      case "TABLE":
        return "table";
      case "TR":
        return "row";
      case "TD":
        return "cell";
      case "TH":
        return "columnheader";
      case "DIALOG":
        return "dialog";
      case "ARTICLE":
        return "article";
      case "SECTION":
        return "region";
      case "OPTION":
        return "option";
      case "PROGRESS":
        return "progressbar";
      case "HR":
        return "separator";
      case "FIELDSET":
      case "DETAILS":
        return "group";
      default:
        return null;
    }
  };

  const LABELABLE = new Set([
    "INPUT",
    "SELECT",
    "TEXTAREA",
    "METER",
    "PROGRESS",
    "OUTPUT",
    "BUTTON",
  ]);
  /** Accessible name from attributes only: cheap, used for ancestors. */
  const attributeName = (element: Element, budget: Budget): string | null => {
    const aria = normalize(element.getAttribute("aria-label"), NAME_CHARS);
    if (aria) return aria;
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const names: string[] = [];
      // IDREFs resolve within the element's own tree, as the browser does.
      const root = rootOf(element);
      for (const id of labelledBy.trim().split(/\s+/).slice(0, 5)) {
        let labelElement: Element | null = null;
        try {
          labelElement = root.querySelector(`[id="${escapeAttributeValue(id)}"]`);
        } catch {
          labelElement = null;
        }
        if (labelElement && !isInspectorNode(labelElement)) {
          names.push(visibleText(labelElement, NAME_CHARS, budget));
        }
      }
      const joined = normalize(names.join(" "), NAME_CHARS);
      if (joined) return joined;
    }
    return null;
  };
  const accessibleName = (element: Element, budget: Budget): string | null => {
    const fromAttributes = attributeName(element, budget);
    if (fromAttributes) return fromAttributes;
    if (isSensitiveElement(element))
      return normalize(element.getAttribute("title"), NAME_CHARS) || null;
    if (LABELABLE.has(element.tagName)) {
      let label: Element | null = null;
      const id = element.getAttribute("id");
      if (id) {
        try {
          label = rootOf(element).querySelector(`label[for="${escapeAttributeValue(id)}"]`);
        } catch {
          label = null;
        }
      }
      label ??= element.closest("label");
      if (label && !isInspectorNode(label)) {
        const text = visibleText(label, NAME_CHARS, budget);
        if (text) return text;
      }
    }
    if (
      element.tagName === "IMG" ||
      element.tagName === "AREA" ||
      (element.tagName === "INPUT" && inputType(element) === "image")
    ) {
      const alt = normalize(element.getAttribute("alt"), NAME_CHARS);
      if (alt) return alt;
    }
    if (element.tagName === "INPUT" && ["button", "submit", "reset"].includes(inputType(element))) {
      // The caption of a button-like input is its value; other input values are never read.
      const caption = normalize(element.getAttribute("value"), NAME_CHARS);
      if (caption) return caption;
    }
    const title = normalize(element.getAttribute("title"), NAME_CHARS);
    if (title) return title;
    if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
      return normalize(element.getAttribute("placeholder"), NAME_CHARS) || null;
    }
    if (element.tagName === "SELECT") return null;
    return visibleText(element, NAME_CHARS, budget) || null;
  };

  const looksGenerated = (value: string): boolean => GENERATED_ID.test(value);
  /** A test id or id unique within the element's own document or shadow root. */
  const stableIdFor = (element: Element): StableId | undefined => {
    const root = rootOf(element);
    const testId = element.getAttribute("data-testid");
    if (
      testId &&
      testId.length <= 200 &&
      testId.trim() &&
      countMatches(`[data-testid="${escapeAttributeValue(testId)}"]`, 2, root) === 1
    ) {
      return { kind: "test-id", value: testId };
    }
    const id = element.getAttribute("id");
    if (
      id &&
      id.length <= 200 &&
      id.trim() &&
      !looksGenerated(id) &&
      countMatches(`[id="${escapeAttributeValue(id)}"]`, 2, root) === 1
    ) {
      return { kind: "id", value: id };
    }
    return undefined;
  };

  /** Structural path within the element's own document or shadow root. */
  const cssPathFor = (element: Element): string => {
    const root = rootOf(element);
    const parts: string[] = [];
    let current: Element | null = element;
    while (current && parts.length < 24) {
      const tag = current.tagName.toLowerCase();
      if (current === current.ownerDocument.documentElement) {
        parts.unshift(tag);
        break;
      }
      const id = current.getAttribute("id");
      if (
        id &&
        id.length <= 100 &&
        !looksGenerated(id) &&
        countMatches(`[id="${escapeAttributeValue(id)}"]`, 2, root) === 1
      ) {
        parts.unshift(`${tag}#${escapeIdentifier(id)}`);
        break;
      }
      const parent: Element | null = current.parentElement;
      let segment = tag;
      if (parent || asShadowRoot(root)) {
        let count = 0;
        let position = 0;
        const siblings = (parent ?? root).children;
        for (let index = 0; index < Math.min(siblings.length, 1_000); index += 1) {
          const sibling = siblings[index]!;
          if (sibling.tagName === current.tagName) {
            count += 1;
            if (sibling === current) position = count;
          }
        }
        if (count > 1 && position > 0) segment += `:nth-of-type(${position})`;
      }
      parts.unshift(segment);
      current = parent;
    }
    return parts.join(" > ").slice(0, 4_000);
  };

  const ancestorDescriptor = (element: Element, budget: Budget): Ancestor => {
    const id = element.getAttribute("id");
    const testId = element.getAttribute("data-testid");
    return {
      tagName: element.tagName.toLowerCase().slice(0, 64),
      id: id && id.length <= 200 && !looksGenerated(id) ? id : null,
      role: implicitRole(element),
      testId: testId && testId.length <= 200 ? testId : null,
      name:
        attributeName(element, budget) ??
        (normalize(element.getAttribute("title"), NAME_CHARS) || null),
    };
  };
  /**
   * Nearest ancestors in the composed tree, so a shadow target names its
   * hosts and a frame target its frames too. A frame document's `<html>` and
   * `<body>` are crossed without being listed; the top document's end the walk.
   */
  const ancestorsFor = (element: Element, budget: Budget): Ancestor[] => {
    const ancestors: Ancestor[] = [];
    let current = composedParent(element);
    for (let steps = 0; current && ancestors.length < MAX_ANCESTORS && steps < 64; steps += 1) {
      if (isDocumentRoot(current)) {
        if (current.ownerDocument === document) break;
      } else {
        ancestors.push(ancestorDescriptor(current, budget));
      }
      current = composedParent(current);
    }
    return ancestors.reverse();
  };

  const shadowHostFor = (host: Element): ShadowHost => {
    const stableId = stableIdFor(host);
    return {
      tagName: host.tagName.toLowerCase().slice(0, 64),
      ...(stableId ? { stableId } : {}),
      cssPath: cssPathFor(host),
    };
  };

  /**
   * The document, or the root path through open shadow roots and same-origin
   * frames (outermost first). A page script can only reach an element inside
   * a closed root if the page handed it over, so that, a detached tree and a
   * path deeper than `MAX_SHADOW_DEPTH` stay unsupported. A frame whose
   * document page script cannot read (cross-origin or sandboxed) is itself
   * the target, `unsupported` (`cross-origin`), exactly as far as it reaches.
   */
  const scopeFor = (element: Element): Anchor["scope"] => {
    if (frames.isFrameElement(element) && !frames.reachableDocument(element)) {
      return { kind: "unsupported", reason: "cross-origin" };
    }
    try {
      return scopeOfRoot(element.getRootNode());
    } catch {
      return { kind: "unsupported", reason: "closed-root" };
    }
  };
  /** `scopeFor` once the element's own root is known. */
  const scopeOfRoot = (start: Node): Anchor["scope"] => {
    const path: RootStep[] = [];
    let shadowSteps = 0;
    let frameSteps = 0;
    let root = start;
    for (let guard = 0; root !== document; guard += 1) {
      if (guard > MAX_SHADOW_DEPTH + frames.MAX_FRAME_DEPTH) {
        return { kind: "unsupported", reason: "shadow-root" };
      }
      if (root.nodeType === 9) {
        // A same-origin frame's document: the frame is the next step out.
        const frame = frames.frameElementOf(root as Document);
        if (!frame || frames.reachableDocument(frame) !== root) {
          return { kind: "unsupported", reason: "cross-origin" };
        }
        const documentPath = frames.documentPathOf(root as Document);
        frameSteps += 1;
        if (!documentPath || frameSteps > frames.MAX_FRAME_DEPTH) {
          return { kind: "unsupported", reason: "iframe" };
        }
        const stableId = stableIdFor(frame);
        path.unshift({
          boundary: "frame",
          tagName: frame.tagName === "FRAME" ? "frame" : "iframe",
          ...(stableId ? { stableId } : {}),
          cssPath: cssPathFor(frame),
          documentPath,
          documentIdentity: frames.documentIdentityOf(root as Document),
        });
        root = frame.getRootNode();
        continue;
      }
      const shadow = asShadowRoot(root);
      if (!shadow) return { kind: "unsupported", reason: "shadow-root" };
      if (shadow.mode !== "open") return { kind: "unsupported", reason: "closed-root" };
      shadowSteps += 1;
      if (shadowSteps > MAX_SHADOW_DEPTH) return { kind: "unsupported", reason: "shadow-root" };
      path.unshift({ boundary: "shadow", ...shadowHostFor(shadow.host) });
      root = shadow.host.getRootNode();
    }
    if (frameSteps > 0) return { kind: "frame", path };
    if (path.length === 0) return { kind: "document" };
    return {
      kind: "shadow",
      hosts: path.map(({ boundary: _boundary, ...host }) => host as ShadowHost),
    };
  };

  const elementQuote = (element: Element, budget: Budget): Quote & { complete: boolean } =>
    surrounding(
      { kind: "enter", node: element },
      { kind: "exit", node: element },
      contextRoot(element, 3),
      ANCHOR_TEXT_CHARS,
      budget,
    );

  /** Each part gets its own small budget so one huge subtree cannot starve the rest. */
  const anchorFor = (element: Element): Anchor => {
    const quote = elementQuote(element, createBudget(3_000, 25));
    const stableId = stableIdFor(element);
    const hasText = Boolean(quote.exact || quote.prefix || quote.suffix);
    return {
      ...(stableId ? { stableId } : {}),
      semantic: {
        tagName: element.tagName.toLowerCase().slice(0, 64),
        role: implicitRole(element),
        name: accessibleName(element, createBudget(1_500, 15)),
      },
      text: hasText ? { exact: quote.exact, prefix: quote.prefix, suffix: quote.suffix } : null,
      ancestors: ancestorsFor(element, createBudget(1_000, 10)),
      cssPath: cssPathFor(element),
      scope: scopeFor(element),
    };
  };

  /**
   * The container of a range at the top level of a shadow root, where no
   * element inside the root contains it: the host's semantics and context,
   * scoped to the root. A stable id or path would address the host in its own
   * root, so it has neither, and `:host` matches nothing in a root query.
   */
  const shadowRootAnchor = (root: ShadowRoot): Anchor => {
    const { stableId: _outerRootId, ...host } = anchorFor(root.host);
    return { ...host, cssPath: ":host", scope: scopeOfRoot(root) };
  };

  const shorten = (value: string, max: number): string =>
    value.length > max ? `${safeSlice(value, max - 1).trimEnd()}…` : value;
  const labelFor = (anchor: Anchor): string => {
    const kind = anchor.semantic.role ?? anchor.semantic.tagName;
    const name = anchor.semantic.name ?? (anchor.text?.exact || null);
    return shorten(name ? `${kind} “${shorten(name, LABEL_NAME_CHARS)}”` : kind, 200);
  };

  const sanitizeUrl = (
    value: string,
    counters: Counters | null,
    base: string = document.baseURI,
  ): string | null => {
    const trimmed = value.trim().slice(0, 4_000);
    if (!trimmed || UNSAFE_URL.test(trimmed)) {
      if (counters) counters.attributesRemoved += 1;
      return null;
    }
    let url: URL;
    try {
      url = new URL(trimmed, base);
    } catch {
      if (counters) counters.attributesRemoved += 1;
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      if (counters) counters.attributesRemoved += 1;
      return null;
    }
    let removed = 0;
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      removed += 1;
    }
    const kept = new URLSearchParams();
    for (const [name, parameter] of Array.from(url.searchParams.entries()).slice(0, 50)) {
      if (TOKEN_PARAMETER.test(name) || OPAQUE_VALUE.test(parameter)) {
        removed += 1;
        continue;
      }
      kept.append(name.slice(0, 100), parameter.slice(0, 200));
    }
    const search = kept.toString();
    url.search = search ? `?${search}` : "";
    if (url.hash.includes("=")) {
      url.hash = "";
      removed += 1;
    }
    if (counters) counters.urlParametersRemoved += removed;
    return url.toString().slice(0, ATTRIBUTE_VALUE_CHARS);
  };

  /** Whitelisted, bounded attributes. Never `value`, event handlers, or `srcdoc`. */
  const sanitizedAttributes = (
    element: Element,
    counters: Counters | null,
  ): Array<[string, string]> => {
    const kept: Array<[string, string]> = [];
    const attributes = element.attributes;
    const total = attributes.length;
    for (let index = 0; index < Math.min(total, 64); index += 1) {
      const attribute = attributes[index]!;
      const name = attribute.name.toLowerCase();
      const raw = attribute.value;
      if (name === "value") {
        if (counters) counters.valuesMasked += 1;
        continue;
      }
      const allowed =
        name === "id" ||
        name === "class" ||
        name === "role" ||
        name === "data-testid" ||
        name === "name" ||
        name === "type" ||
        name === "href" ||
        name === "src" ||
        name === "alt" ||
        name === "title" ||
        name === "placeholder" ||
        name === "for" ||
        (name.startsWith("aria-") && name.length <= 40 && /^[a-z-]+$/.test(name));
      if (!allowed || kept.length >= MAX_EVIDENCE_ATTRIBUTES) {
        if (counters) counters.attributesRemoved += 1;
        continue;
      }
      if (name === "href" || name === "src") {
        // Relative to the element's own document, which a frame may not share.
        const url = sanitizeUrl(raw, counters, element.ownerDocument?.baseURI ?? document.baseURI);
        if (url !== null) kept.push([name, url]);
        continue;
      }
      if (name === "class") {
        kept.push([name, normalize(raw, 200)]);
        continue;
      }
      if (name === "placeholder" && isSensitiveElement(element)) {
        kept.push([name, normalize(raw, 80)]);
        continue;
      }
      kept.push([name, raw.slice(0, ATTRIBUTE_VALUE_CHARS)]);
    }
    if (counters && total > 64) counters.attributesRemoved += total - 64;
    return kept;
  };

  const sanitizedHtml = (root: Element, counters: Counters, budget: Budget): string => {
    const output: string[] = [];
    let length = 0;
    let nodes = 0;
    let truncated = false;
    const push = (value: string) => {
      if (length + value.length > HTML_CHARS) {
        truncated = true;
        return false;
      }
      output.push(value);
      length += value.length;
      return true;
    };
    const emit = (node: Node, depth: number): void => {
      if (truncated) return;
      if (!spend(budget) || nodes >= HTML_NODES) {
        truncated = true;
        return;
      }
      nodes += 1;
      if (node.nodeType === 3) {
        const text = (node.nodeValue ?? "").slice(0, 800).replace(/\s+/g, " ");
        if (text.trim() || text === " ") push(escapeHtml(text.slice(0, 200)));
        return;
      }
      if (!isElement(node) || node.hasAttribute(UI_ATTRIBUTE)) return;
      const tag = node.tagName.toLowerCase();
      if (HTML_DROP_TAGS.has(tag) || !KNOWN_TAG.test(tag) || tag.length > 40) return;
      if (tag === "iframe" && node.hasAttribute("srcdoc")) counters.attributesRemoved += 1;
      const attributes = sanitizedAttributes(node, node === root ? null : counters)
        .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
        .join("");
      if (!push(`<${tag}${attributes}>`)) return;
      if (VOID_TAGS.has(tag) || tag === "iframe") {
        if (tag === "iframe") push("</iframe>");
        return;
      }
      if (isSensitiveElement(node)) {
        if (node.firstChild) counters.valuesMasked += 1;
        push("[masked]");
      } else if (tag === "textarea") {
        if (node.firstChild) counters.valuesMasked += 1;
      } else if (depth >= HTML_DEPTH) {
        if (node.firstChild) push("…");
      } else {
        const children = node.childNodes;
        const count = Math.min(children.length, 40);
        for (let index = 0; index < count && !truncated; index += 1) {
          emit(children[index]!, depth + 1);
        }
        if (children.length > count) push("…");
      }
      push(`</${tag}>`);
    };
    emit(root, 0);
    if (truncated) {
      const suffix = "<!-- truncated -->";
      if (length + suffix.length <= HTML_CHARS) output.push(suffix);
    }
    return output.join("").slice(0, HTML_CHARS);
  };

  const computedStyles = (element: Element): Record<string, string> => {
    const styles: Record<string, string> = {};
    try {
      const computed = (element.ownerDocument?.defaultView ?? window).getComputedStyle(element);
      for (const property of STYLE_PROPERTIES) {
        const value = computed.getPropertyValue(property);
        if (typeof value === "string" && value) styles[property] = value.slice(0, 200);
      }
    } catch {
      // Styles are optional evidence.
    }
    return styles;
  };

  /** Workspace-relative path segments, or null for anything that could escape or mislead. */
  const sourceSegments = (value: string): string[] | null => {
    if (value.length > 1_000 || /[\\:\u0000-\u001f\u007f]/.test(value)) return null;
    const segments = value.split("/");
    return segments.every((segment) => segment && segment !== "." && segment !== "..")
      ? segments
      : null;
  };

  const metaContent = (name: string, doc: Document): string | null => {
    const meta = doc.querySelector(`meta[name="${name}"]`);
    return meta ? (meta.getAttribute("content") ?? "").trim() : null;
  };

  /**
   * Development source hints from the documented `data-orkestrator-source`
   * convention, nearest element first. Never reads framework internals. The
   * page declares these, so they are candidates: `verified` is always false
   * here and only the backend's workspace check may set it. `placement`
   * records whether the hint was on the selected element itself, which is
   * what component grouping requires (to-do 8339, retired). A frame document
   * declares its own producer and root, so the walk stays in the element's
   * document.
   */
  const sourceHintsFor = (element: Element) => {
    const doc = documentOf(element);
    const rootValue = metaContent(SOURCE_ROOT_META, doc)?.replace(/^\.\/+|\/+$/g, "") ?? "";
    const root = rootValue === "" || rootValue === "." ? [] : sourceSegments(rootValue);
    if (!root) return [];
    const declared = metaContent(SOURCE_PRODUCER_META, doc) ?? "";
    const producer = /^[\x21-\x7e][\x20-\x7e]{0,99}$/.test(declared)
      ? declared.trim()
      : SOURCE_ATTRIBUTE;
    const hints: Array<{
      producer: string;
      path: string;
      line?: number;
      component?: string;
      verified: false;
      placement: "target" | "ancestor";
    }> = [];
    let current: Element | null = element;
    for (let depth = 0; current && depth < SOURCE_HINT_DEPTH; depth += 1) {
      const raw = current.getAttribute(SOURCE_ATTRIBUTE);
      const match = raw ? /^(.+?)(?::(\d{1,7}))?(?::\d{1,7})?$/.exec(raw.trim()) : null;
      const segments = match ? sourceSegments(match[1]!.replace(/^\.\//, "")) : null;
      const path = segments ? [...root, ...segments].join("/") : "";
      if (path && path.length <= 1_000 && !hints.some((hint) => hint.path === path)) {
        const line = match![2] ? Number(match![2]) : 0;
        const component = (current.getAttribute(SOURCE_COMPONENT_ATTRIBUTE) ?? "")
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trim()
          .slice(0, 200);
        hints.push({
          producer,
          path,
          ...(line > 0 ? { line } : {}),
          ...(component ? { component } : {}),
          verified: false,
          // From the traversal depth, before path deduplication: only a
          // hint stamped on the selected element itself is `target`.
          placement: depth === 0 ? "target" : "ancestor",
        });
        if (hints.length >= MAX_SOURCE_HINTS) break;
      }
      current = composedParent(current);
      if (current && current.ownerDocument !== doc) break;
    }
    return hints;
  };

  const newCounters = (): Counters => ({
    attributesRemoved: 0,
    valuesMasked: 0,
    urlParametersRemoved: 0,
  });

  /** Everything a selected element contributes to a capture, bounded. */
  const describeElement = (element: Element) => {
    const counters = newCounters();
    const anchor = anchorFor(element);
    const attributes: Record<string, string> = {};
    for (const [name, value] of sanitizedAttributes(element, counters)) attributes[name] = value;
    if (isSensitiveElement(element) || element.tagName === "TEXTAREA") counters.valuesMasked += 1;
    const evidence = {
      text: isSensitiveElement(element)
        ? ""
        : visibleText(element, EVIDENCE_TEXT_CHARS, createBudget(3_000, 20)),
      attributes,
      styles: computedStyles(element),
      hierarchy: anchor.ancestors,
      html: sanitizedHtml(element, counters, createBudget(3_000, 25)),
    };
    const sourceHints = sourceHintsFor(element);
    return {
      target: { kind: "element", label: labelFor(anchor), anchor, rect: rectOf(element) },
      evidence: sourceHints.length > 0 ? { ...evidence, sourceHints } : evidence,
      redaction: counters,
    };
  };

  const markerFor = (container: Node, offset: number): Marker => {
    if (container.nodeType === 3) return { kind: "text", node: container, offset };
    const child = container.childNodes[offset];
    return child ? { kind: "enter", node: child } : { kind: "exit", node: container };
  };

  /**
   * The selection as `getComposedRanges` reads it through every open shadow
   * root on its path. An endpoint inside a root not listed reads as the
   * position around its host, so each host at a boundary lists its root and
   * the read repeats, one level per pass. A closed root's host has no
   * `shadowRoot`, so its content stays out of reach.
   */
  const composedRangeOf = (selection: Selection): StaticRange | null => {
    if (typeof selection.getComposedRanges !== "function") return null;
    const shadowRoots: ShadowRoot[] = [];
    try {
      let composed = selection.getComposedRanges({ shadowRoots })[0] ?? null;
      for (let pass = 0; composed && pass <= MAX_SHADOW_DEPTH; pass += 1) {
        const before = shadowRoots.length;
        for (const host of [
          composed.startContainer.childNodes[composed.startOffset],
          composed.endContainer.childNodes[composed.endOffset - 1],
        ]) {
          const root = isElement(host) ? host.shadowRoot : null;
          if (root && !shadowRoots.includes(root)) shadowRoots.push(root);
        }
        if (shadowRoots.length === before) break;
        composed = selection.getComposedRanges({ shadowRoots })[0] ?? null;
      }
      return composed;
    } catch {
      return null;
    }
  };

  /**
   * The range a text selection names, or null when nothing is selected. The
   * two endpoints must share one tree: a selection across a shadow boundary
   * is `unsupported`, because a range and a text map each cover one tree. So
   * is a tree-local selection that `getRangeAt` reports differently, which means
   * an endpoint sits in a tree page script cannot reach, a closed root. Select
   * all is the one exception: Chromium composes it as the root element's
   * contents and keeps a narrower live range, as it always has.
   */
  const selectionRange = (
    selection: Selection,
  ): { range: Range } | { error: "unsupported" } | null => {
    if (selection.rangeCount === 0) return null;
    const composed = composedRangeOf(selection);
    if (!composed) {
      return selection.isCollapsed ? null : { range: selection.getRangeAt(0).cloneRange() };
    }
    if (composed.collapsed) return null;
    const root = composed.startContainer.getRootNode();
    if (root !== composed.endContainer.getRootNode()) return { error: "unsupported" };
    if (root === document) {
      const live = selection.getRangeAt(0);
      const agrees =
        composed.startContainer === document.documentElement ||
        (live.startContainer === composed.startContainer &&
          live.startOffset === composed.startOffset &&
          live.endContainer === composed.endContainer &&
          live.endOffset === composed.endOffset);
      return agrees && !live.collapsed ? { range: live.cloneRange() } : { error: "unsupported" };
    }
    // Document.getSelection retargets even valid open-root ranges. Read the
    // innermost root's local selection instead: it preserves this tree's real
    // endpoints, but retargets an inaccessible nested closed root to its host.
    const local = (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.();
    if (!local || local.rangeCount === 0) return { error: "unsupported" };
    const live = local.getRangeAt(0);
    if (
      live.startContainer !== composed.startContainer ||
      live.startOffset !== composed.startOffset ||
      live.endContainer !== composed.endContainer ||
      live.endOffset !== composed.endOffset
    )
      return { error: "unsupported" };
    const range = document.createRange();
    range.setStart(composed.startContainer, composed.startOffset);
    range.setEnd(composed.endContainer, composed.endOffset);
    return { range };
  };

  /** A text selection's quote, containing anchor, and geometry; null when unsupported. */
  const describeRange = (
    range: Range,
  ):
    | { error: "unsupported" | "sensitive" | "empty" }
    | {
        target: Record<string, unknown>;
        evidence: Record<string, unknown>;
        redaction: Counters;
      } => {
    const common = range.commonAncestorContainer;
    // At a shadow root's top level no element inside the root contains the range.
    const topLevel =
      asShadowRoot(common) ?? (isElement(common) ? null : asShadowRoot(common.parentNode));
    const container = topLevel ? topLevel.host : isElement(common) ? common : common.parentElement;
    if (!container) return { error: "unsupported" };
    try {
      if (scopeOfRoot(common.getRootNode()).kind === "unsupported") return { error: "unsupported" };
    } catch {
      return { error: "unsupported" };
    }
    if (isInspectorNode(container)) return { error: "unsupported" };
    if (insideSensitive(range.startContainer) || insideSensitive(range.endContainer)) {
      return { error: "sensitive" };
    }
    try {
      const searched = topLevel ?? container;
      if (searched.querySelector(SENSITIVE_SELECTOR) && range.intersectsNode) {
        const sensitive = searched.querySelectorAll(SENSITIVE_SELECTOR);
        for (let index = 0; index < Math.min(sensitive.length, 64); index += 1) {
          if (range.intersectsNode(sensitive[index]!)) return { error: "sensitive" };
        }
      }
    } catch {
      return { error: "unsupported" };
    }
    const quote = surrounding(
      markerFor(range.startContainer, range.startOffset),
      markerFor(range.endContainer, range.endOffset),
      rangeContextRoot(common),
      QUOTE_CHARS,
      createBudget(8_000, 40),
    );
    if (!quote.exact) return { error: "empty" };
    const containerAnchor = topLevel ? shadowRootAnchor(topLevel) : anchorFor(container);
    const rects: Rect[] = [];
    try {
      const clientRects = range.getClientRects();
      for (let index = 0; index < Math.min(clientRects.length, 64); index += 1) {
        const rect = clientRects[index]!;
        if (rect.width > 0 || rect.height > 0) {
          rects.push(
            roundRect({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }),
          );
        }
      }
    } catch {
      // Geometry is supporting context only.
    }
    const counters = newCounters();
    return {
      target: {
        kind: "text-range",
        label: shorten(`“${shorten(quote.exact, 60)}”`, 200),
        quote: { exact: quote.exact, prefix: quote.prefix, suffix: quote.suffix },
        container: containerAnchor,
        rect: rectOf(range),
        rects,
      },
      evidence: {
        text: quote.exact.slice(0, EVIDENCE_TEXT_CHARS),
        attributes: {},
        styles: computedStyles(container),
        hierarchy: containerAnchor.ancestors,
        html: sanitizedHtml(container, counters, createBudget(3_000, 25)),
      },
      redaction: counters,
    };
  };

  /**
   * Viewport rectangles of detectable sensitive fields, for opaque masks, in
   * the document, every open shadow root down to `MAX_SHADOW_DEPTH` and every
   * same-origin frame down to `MAX_FRAME_DEPTH` (rectangles mapped into the
   * top viewport). `complete` is false when any field may have been missed:
   * the budget ran out, roots or frames nest deeper than the limit, a query
   * failed, or more than `MAX_SENSITIVE_RECTS` fields are on screen. Main
   * then drops the image rather than spool pixels it could not mask. Closed
   * roots and cross-origin frames are invisible to page script and stay
   * unmasked (a known limitation).
   */
  const sensitiveScan = (
    budget: Budget = createBudget(SENSITIVE_SCAN_VISITS, SENSITIVE_SCAN_MS),
  ): { rects: Rect[]; complete: boolean } => {
    const rects: Rect[] = [];
    let complete = true;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const collect = (root: Root): boolean => {
      let candidates: NodeListOf<Element>;
      try {
        candidates = root.querySelectorAll(SENSITIVE_SELECTOR);
      } catch {
        return false;
      }
      for (let index = 0; index < candidates.length; index += 1) {
        if (!spend(budget)) return false;
        const element = candidates[index]!;
        if (
          isInspectorNode(element) ||
          (element.tagName === "INPUT" && inputType(element) === "hidden")
        ) {
          continue;
        }
        const rect = rectOf(element);
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (
          rect.x + rect.width <= 0 ||
          rect.y + rect.height <= 0 ||
          rect.x >= width ||
          rect.y >= height
        ) {
          continue;
        }
        if (rects.length >= MAX_SENSITIVE_RECTS) return false;
        rects.push(rect);
      }
      return true;
    };
    /** Query `root`, then walk its elements in tree order and enter each open root and frame. */
    const scan = (root: Root, depth: number, frameDepth: number): boolean => {
      if (!collect(root)) return false;
      let element: Element | null = root.firstElementChild;
      while (element) {
        if (!spend(budget)) return false;
        const shadow: ShadowRoot | null = element.hasAttribute(UI_ATTRIBUTE)
          ? null
          : element.shadowRoot;
        if (shadow) {
          if (depth >= MAX_SHADOW_DEPTH || !scan(shadow, depth + 1, frameDepth)) return false;
        }
        const frameDocument = frames.isFrameElement(element)
          ? frames.reachableDocument(element)
          : null;
        if (frameDocument) {
          if (frameDepth >= frames.MAX_FRAME_DEPTH || !scan(frameDocument, 0, frameDepth + 1)) {
            return false;
          }
        }
        if (element.firstElementChild && !element.hasAttribute(UI_ATTRIBUTE)) {
          element = element.firstElementChild;
          continue;
        }
        while (element && !element.nextElementSibling) element = element.parentElement;
        element = element ? element.nextElementSibling : null;
      }
      return true;
    };
    try {
      complete = scan(document, 0, 0);
    } catch {
      complete = false;
    }
    return { rects, complete };
  };

  // -------------------------------------------------------------------------
  // Resolver: ordered, deterministic rules. Geometry never establishes identity.

  type Verdict = boolean | null;
  const contextVerdict = (candidate: Element, anchor: Anchor, budget: Budget): Verdict => {
    const stored = anchor.text;
    const prefix = normalize(stored?.prefix, CONTEXT_CHARS).slice(-24).toLowerCase();
    const suffix = normalize(stored?.suffix, CONTEXT_CHARS).slice(0, 24).toLowerCase();
    if (!prefix && !suffix) return null;
    const current = elementQuote(candidate, budget);
    const before = current.prefix.toLowerCase();
    const after = current.suffix.toLowerCase();
    const prefixOk = Boolean(prefix) && before.includes(prefix);
    const suffixOk = Boolean(suffix) && after.includes(suffix);
    // An inserted sibling changes one side; both sides changing contradicts identity.
    return prefixOk || suffixOk;
  };
  const ancestorVerdict = (candidate: Element, anchor: Anchor, budget: Budget): Verdict => {
    const identifying = anchor.ancestors.filter(
      (ancestor) => ancestor.id || ancestor.testId || ancestor.name,
    );
    if (identifying.length === 0) return null;
    const current = ancestorsFor(candidate, budget);
    return identifying.every((expected) =>
      current.some(
        (actual) =>
          actual.tagName === expected.tagName &&
          (!expected.id || actual.id === expected.id) &&
          (!expected.testId || actual.testId === expected.testId) &&
          (!expected.name || sameText(actual.name, expected.name)),
      ),
    );
  };
  const corroboration = (
    candidate: Element,
    anchor: Anchor,
    budget: Budget,
  ): "corroborated" | "neutral" | "contradicted" => {
    const verdicts = [
      ancestorVerdict(candidate, anchor, budget),
      contextVerdict(candidate, anchor, budget),
    ];
    if (verdicts.includes(false)) return "contradicted";
    return verdicts.includes(true) ? "corroborated" : "neutral";
  };
  const identityMatches = (candidate: Element, anchor: Anchor, budget: Budget): boolean => {
    if (candidate.tagName.toLowerCase() !== anchor.semantic.tagName) return false;
    if ((implicitRole(candidate) ?? null) !== anchor.semantic.role) return false;
    if (anchor.semantic.name !== null) {
      return similarText(accessibleName(candidate, budget), anchor.semantic.name);
    }
    if (anchor.text?.exact)
      return similarText(visibleText(candidate, ANCHOR_TEXT_CHARS, budget), anchor.text.exact);
    return true;
  };

  const result = (
    state: Resolution["state"],
    rule: Resolution["rule"],
    candidateCount: number,
    element: Element | null = null,
    range: Range | null = null,
  ): Resolution => ({
    state,
    rule,
    candidateCount,
    rect: element ? rectOf(element) : range ? rectOf(range) : null,
    element,
    range,
  });
  /** Budget or deadline exhausted: distinct from an unsupported scope. */
  const tooComplex = (): Resolution => result("too-complex", "none", 0);

  const stableIdSelector = (stableId: StableId): string =>
    stableId.kind === "test-id"
      ? `[data-testid="${escapeAttributeValue(stableId.value)}"]`
      : `[id="${escapeAttributeValue(stableId.value)}"]`;
  /** Page elements in `root` matching `selector`, at most 20; none for an invalid selector. */
  const queryPage = (root: Root, selector: string): Element[] => {
    try {
      return Array.from(root.querySelectorAll(selector))
        .slice(0, 20)
        .filter((element) => !isInspectorNode(element));
    } catch {
      return [];
    }
  };
  const elementsByTag = (root: Root, tagName: string): ArrayLike<Element> => {
    if (root.nodeType === 9) return (root as Document).getElementsByTagName(tagName);
    try {
      return root.querySelectorAll(escapeIdentifier(tagName));
    } catch {
      return [];
    }
  };

  let seenShadowRoots: ShadowRoot[] = [];
  const noteShadowRoot = (root: ShadowRoot): void => {
    if (seenShadowRoots.length < MAX_SEEN_SHADOW_ROOTS && !seenShadowRoots.includes(root)) {
      seenShadowRoots.push(root);
    }
  };
  let undefinedHosts: Element[] = [];
  /**
   * A host without a shadow root that is not yet `:defined` will usually
   * attach its root when its definition arrives, which no mutation reports.
   * `:defined` is read from the element, so this also works in an isolated
   * world, where `customElements` is null.
   */
  const noteUndefinedHost = (host: Element): void => {
    if (undefinedHosts.length >= MAX_UNDEFINED_HOSTS || undefinedHosts.includes(host)) return;
    // Built-in elements are always defined; only a custom element name can wait.
    if (!host.localName.includes("-")) return;
    let defined = false;
    try {
      defined = host.matches(":defined");
    } catch {
      // Without `:defined` support, assume the definition may still arrive.
    }
    if (!defined) undefinedHosts.push(host);
  };

  /**
   * The one element in `root` a root-path step names: same tag, found by
   * stable id when that is unique and otherwise by structural path. An empty
   * list is `missing`; several are `ambiguous`.
   */
  const matchStep = (root: Root, step: ShadowHost): Element[] => {
    const sameTag = (element: Element) => element.tagName.toLowerCase() === step.tagName;
    const byId = step.stableId
      ? queryPage(root, stableIdSelector(step.stableId)).filter(sameTag)
      : [];
    if (byId.length === 1) return byId;
    return queryPage(root, step.cssPath).filter((candidate) => {
      if (!sameTag(candidate)) return false;
      // Structural paths without an ID start at the root's direct children.
      // ShadowRoot querySelectorAll otherwise also accepts descendant suffixes.
      if (asShadowRoot(root) && !step.cssPath.includes("#")) {
        let top = candidate;
        for (let index = 1; index < step.cssPath.split(" > ").length; index += 1) {
          if (!top.parentElement) return false;
          top = top.parentElement;
        }
        if (top.parentNode !== root) return false;
      }
      // Never substitute a different component or frame for a saved stable identity.
      if (step.stableId) {
        const attribute = step.stableId.kind === "test-id" ? "data-testid" : "id";
        if (candidate.getAttribute(attribute) !== step.stableId.value) return false;
      }
      return true;
    });
  };

  /**
   * Rule 1, root path: each step must match exactly one element in the root
   * that contains it (`matchStep`). A shadow host must still have an open
   * shadow root; a frame must still show a same-origin document with the
   * recorded path, so a frame that navigated elsewhere never stands in for
   * the one annotated. The later rules then run in the innermost root. A
   * step that is gone, closed, not yet attached or navigated away is
   * `missing`; a frame that became cross-origin is `unsupported`.
   */
  const resolveRoot = (
    scope: Anchor["scope"],
    budget: Budget,
  ): { root: Root } | { failed: Resolution } => {
    if (scope.kind === "document") return { root: document };
    let steps: RootStep[] | null = null;
    if (scope.kind === "shadow" && Array.isArray(scope.hosts)) {
      steps =
        scope.hosts.length > 0 && scope.hosts.length <= MAX_SHADOW_DEPTH
          ? scope.hosts.map((host) => ({ boundary: "shadow" as const, ...host }))
          : null;
    } else if (scope.kind === "frame" && Array.isArray(scope.path)) {
      const frameCount = scope.path.filter((step) => step?.boundary === "frame").length;
      steps =
        frameCount > 0 &&
        frameCount <= frames.MAX_FRAME_DEPTH &&
        scope.path.length - frameCount <= MAX_SHADOW_DEPTH
          ? scope.path
          : null;
    }
    if (!steps) return { failed: result("unsupported", "none", 0) };
    let root: Root = document;
    for (const step of steps) {
      if (!spend(budget)) return { failed: tooComplex() };
      const matches = matchStep(root, step);
      if (matches.length > 1) return { failed: result("ambiguous", "none", matches.length) };
      const match = matches[0];
      if (step.boundary === "frame") {
        if (!match || !frames.isFrameElement(match))
          return { failed: result("missing", "none", 0) };
        frames.noteFrame(match);
        const frameDocument = frames.reachableDocument(match);
        if (!frameDocument) return { failed: result("unsupported", "none", 0) };
        if (
          frames.documentPathOf(frameDocument) !== step.documentPath ||
          (step.documentIdentity !== undefined
            ? frames.documentIdentityOf(frameDocument) !== step.documentIdentity
            : frameDocument.URL.includes("?") || step.documentPath.includes(":opaque"))
        ) {
          return { failed: result("missing", "none", 0) };
        }
        root = frameDocument;
        continue;
      }
      const shadow: ShadowRoot | null = match?.shadowRoot ?? null;
      if (!shadow) {
        if (match) noteUndefinedHost(match);
        return { failed: result("missing", "none", 0) };
      }
      noteShadowRoot(shadow);
      root = shadow;
    }
    return { root };
  };

  const resolveElement = (anchor: Anchor, budget: Budget): Resolution => {
    const scope = resolveRoot(anchor.scope, budget);
    if ("failed" in scope) return scope.failed;
    const scoped = scope.root;
    let ambiguousCount = 0;
    let staleCandidate = false;
    // One semantic candidate with no corroborating evidence either way: it
    // may be the target, but nothing proves it. Rule 4 may still confirm it.
    let unverifiedCandidate = false;

    // Rule 2: unique stable id with compatible identity.
    if (anchor.stableId) {
      const matches = queryPage(scoped, stableIdSelector(anchor.stableId));
      if (matches.length === 1) {
        const candidate = matches[0]!;
        if (identityMatches(candidate, anchor, budget))
          return result("matched", "stable-id", 1, candidate);
        if (budget.exhausted) return tooComplex();
        return result("stale", "stable-id", 1);
      }
      if (matches.length > 1) ambiguousCount = matches.length;
    }

    // Rule 3: scoped semantic identity corroborated by ancestors or surrounding text.
    if (anchor.semantic.name) {
      const all = elementsByTag(scoped, anchor.semantic.tagName);
      if (all.length > 5_000) return tooComplex();
      const candidates: Element[] = [];
      for (let index = 0; index < all.length; index += 1) {
        if (!spend(budget)) return tooComplex();
        const element = all[index]!;
        if (isInspectorNode(element)) continue;
        if ((implicitRole(element) ?? null) !== anchor.semantic.role) continue;
        if (!sameText(accessibleName(element, budget), anchor.semantic.name)) continue;
        candidates.push(element);
        if (candidates.length > 50) break;
      }
      if (budget.exhausted) return tooComplex();
      if (candidates.length > 0) {
        const verdicts = candidates.map((candidate) => corroboration(candidate, anchor, budget));
        if (budget.exhausted) return tooComplex();
        const corroborated = candidates.filter(
          (_candidate, index) => verdicts[index] === "corroborated",
        );
        if (corroborated.length === 1) {
          return result("matched", "semantic-context", candidates.length, corroborated[0]!);
        }
        if (corroborated.length > 1)
          return result("ambiguous", "semantic-context", corroborated.length);
        if (candidates.length === 1 && verdicts[0] === "neutral") unverifiedCandidate = true;
        else if (candidates.length > 1) {
          ambiguousCount = Math.max(ambiguousCount, candidates.length);
        } else staleCandidate = true;
      }
    }

    // Rule 4: the structural path, only with supporting identity and context.
    if (anchor.cssPath) {
      const matches = queryPage(scoped, anchor.cssPath);
      if (matches.length === 1) {
        const candidate = matches[0]!;
        const hasSupport = Boolean(anchor.semantic.name || anchor.text?.exact);
        if (
          hasSupport &&
          identityMatches(candidate, anchor, budget) &&
          corroboration(candidate, anchor, budget) !== "contradicted"
        ) {
          return result("matched", "structural-path", 1, candidate);
        }
        if (budget.exhausted) return tooComplex();
        if (candidate.tagName.toLowerCase() === anchor.semantic.tagName) staleCandidate = true;
      }
    }
    if (budget.exhausted) return tooComplex();
    if (ambiguousCount > 1) return result("ambiguous", "none", ambiguousCount);
    // Only exactly one corroborated candidate may match (rule 3 in
    // docs/architecture/web-page-annotations.md, "Resolution rules").
    if (unverifiedCandidate) return result("ambiguous", "semantic-context", 1);
    if (staleCandidate) return result("stale", "none", 1);
    return result("missing", "none", 0);
  };

  type TextMap = { text: string; nodes: Node[]; offsets: number[] };
  const cachedTextMaps = new Map<Root, TextMap | null>();
  /** Whitespace-normalized text of one tree with a map back to its text nodes, bounded. */
  const textMapOf = (scoped: Root, budget: Budget): TextMap | null => {
    const cached = cachedTextMaps.get(scoped);
    if (cached !== undefined) return cached;
    const limit = 400_000;
    const characters: string[] = [];
    const nodes: Node[] = [];
    const offsets: number[] = [];
    let last: { node: Node; offset: number } | null = null;
    let previousSpace = true;
    const appendSpace = () => {
      if (previousSpace || !last) return;
      characters.push(" ");
      nodes.push(last.node);
      offsets.push(last.offset);
      previousSpace = true;
    };
    const root: Node =
      scoped.nodeType === 9
        ? ((scoped as Document).body ?? (scoped as Document).documentElement)
        : scoped;
    const stack: Array<{ node: Node; exit: boolean }> = [{ node: root, exit: false }];
    while (stack.length > 0) {
      if (!spend(budget) || characters.length > limit) {
        cachedTextMaps.set(scoped, null);
        return null;
      }
      const { node, exit } = stack.pop()!;
      if (exit) {
        if (BLOCK_TAGS.has((node as Element).tagName)) appendSpace();
        continue;
      }
      if (node.nodeType === 3) {
        const value = node.nodeValue ?? "";
        for (let index = 0; index < value.length; index += 1) {
          const character = value[index]!;
          if (/\s/.test(character)) {
            last = { node, offset: index };
            appendSpace();
            continue;
          }
          characters.push(character);
          nodes.push(node);
          offsets.push(index);
          last = { node, offset: index };
          previousSpace = false;
        }
        continue;
      }
      if (isElement(node)) {
        if (node !== root && skipsText(node)) continue;
        if (BLOCK_TAGS.has(node.tagName)) appendSpace();
        stack.push({ node, exit: true });
      } else if (node !== root) {
        continue;
      }
      const children = node.childNodes;
      for (let index = Math.min(children.length, MAX_CHILDREN * 5) - 1; index >= 0; index -= 1) {
        stack.push({ node: children[index]!, exit: false });
      }
    }
    const map = { text: characters.join(""), nodes, offsets };
    cachedTextMaps.set(scoped, map);
    return map;
  };

  const resolveText = (quote: Quote, container: Anchor, budget: Budget): Resolution => {
    const scope = resolveRoot(container.scope, budget);
    if ("failed" in scope) return scope.failed;
    const exact = normalize(quote.exact, QUOTE_CHARS);
    if (!exact) return result("missing", "none", 0);
    // A sensitive element's text is in no text map, including a root it hosts.
    const shadow = asShadowRoot(scope.root);
    if (shadow && insideSensitive(shadow.host)) return result("missing", "none", 0);
    const map = textMapOf(scope.root, budget);
    if (!map) return tooComplex();
    const occurrences: number[] = [];
    for (let from = 0; occurrences.length <= 20;) {
      const found = map.text.indexOf(exact, from);
      if (found < 0) break;
      occurrences.push(found);
      from = found + 1;
    }
    if (occurrences.length === 0) return result("missing", "none", 0);
    const prefix = normalize(quote.prefix, CONTEXT_CHARS).slice(-24);
    const suffix = normalize(quote.suffix, CONTEXT_CHARS).slice(0, 24);
    // Tree-wide text: compare only the characters adjacent to each occurrence.
    const verdictAt = (index: number): Verdict => {
      if (!prefix && !suffix) return null;
      const before = map.text.slice(Math.max(0, index - prefix.length - 16), index);
      const after = map.text.slice(index + exact.length, index + exact.length + suffix.length + 16);
      return (
        (Boolean(prefix) && before.includes(prefix)) || (Boolean(suffix) && after.includes(suffix))
      );
    };
    const verdicts = occurrences.map(verdictAt);
    const corroborated = occurrences.filter((_index, position) => verdicts[position] === true);
    const rangeAt = (index: number): Range | null => {
      try {
        const range = document.createRange();
        const end = index + exact.length - 1;
        range.setStart(map.nodes[index]!, map.offsets[index]!);
        range.setEnd(map.nodes[end]!, map.offsets[end]! + 1);
        return range;
      } catch {
        return null;
      }
    };
    let chosen: number | null = null;
    if (corroborated.length === 1) chosen = corroborated[0]!;
    else if (corroborated.length > 1) return result("ambiguous", "text-quote", corroborated.length);
    else if (occurrences.length === 1 && verdicts[0] === null) chosen = occurrences[0]!;
    else if (occurrences.length > 1) return result("ambiguous", "text-quote", occurrences.length);
    else return result("stale", "text-quote", 1);
    const range = rangeAt(chosen);
    if (!range) return result("missing", "none", 0);
    return result("matched", "text-quote", occurrences.length, null, range);
  };

  const resolveTarget = (target: Record<string, unknown>, budget: Budget): Resolution => {
    try {
      if (target.kind === "element" && target.anchor) {
        return resolveElement(target.anchor as Anchor, budget);
      }
      if (target.kind === "text-range" && target.quote && target.container) {
        return resolveText(target.quote as Quote, target.container as Anchor, budget);
      }
    } catch {
      return tooComplex();
    }
    return result("unsupported", "none", 0);
  };

  /** Cheap summary for the hover tooltip: role or tag plus a bounded name. */
  const hoverLabel = (element: Element): string =>
    labelFor({
      semantic: {
        tagName: element.tagName.toLowerCase().slice(0, 64),
        role: implicitRole(element),
        name: accessibleName(element, createBudget(400, 4)),
      },
      text: null,
      ancestors: [],
      cssPath: "",
      scope: { kind: "document" },
    });

  return {
    UI_ATTRIBUTE,
    MAX_SHADOW_DEPTH,
    MAX_FRAME_DEPTH: frames.MAX_FRAME_DEPTH,
    createBudget,
    composedParent,
    isDocumentRoot,
    isLive,
    /** A same-origin frame's document, or null (cross-origin, sandboxed, not a frame). */
    frameDocument: (element: Element): Document | null =>
      frames.isFrameElement(element) ? frames.reachableDocument(element) : null,
    framePoint: frames.framePoint,
    composedContains,
    elementOf,
    hoverLabel,
    rectOf,
    isInspectorNode,
    isSensitiveElement,
    insideSensitive,
    anchorFor,
    labelFor,
    describeElement,
    selectionRange,
    describeRange,
    sensitiveScan,
    sanitizeUrl,
    sanitizedHtml,
    visibleText,
    resolveTarget,
    resetResolverCache: () => {
      cachedTextMaps.clear();
      seenShadowRoots = [];
      undefinedHosts = [];
      frames.resetSeen();
    },
    /** Frame elements the resolver matched since the last reset, at most 16. */
    framesSeen: frames.framesSeen,
    /** Open shadow roots entered since the last reset, at most 64. */
    shadowRootsSeen: (): ShadowRoot[] => seenShadowRoots.slice(),
    /** Hosts found without a root before being defined since the last reset, at most 50. */
    undefinedHostsSeen: (): Element[] => undefinedHosts.slice(),
  };
}

export type BrowserPreviewAnchorKit = ReturnType<typeof browserPreviewAnchorKit>;

/**
 * A page-evaluable expression for a no-argument factory of the anchor kit
 * built with its frame helpers. Page scripts receive this as `kitFactory`.
 */
export function browserPreviewAnchorKitSource(): string {
  return `(() => (${browserPreviewAnchorKit.toString()})(${browserPreviewFrameKit.toString()}))`;
}
