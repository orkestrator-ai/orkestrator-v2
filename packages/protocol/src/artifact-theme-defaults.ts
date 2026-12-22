/**
 * The theme an HTML artifact is authored, previewed and printed against: the
 * `--ork-*` custom properties with their default values, and the base style
 * that uses them.
 *
 * A displayed frame receives the application's live values
 * (`apps/web/src/lib/chat/artifact-theme.ts`). Everything that renders a page
 * without the application (the preview worker, PDF output, a prepared document
 * before its host answers) uses these, so a page looks the same in a preview as
 * in the transcript. `artifact-theme-defaults.test.ts` keeps the dark values equal to
 * `apps/web/src/index.css`.
 */
import { CHART_PALETTE } from "./chart-svg.js";

export type ArtifactThemeAppearance = "light" | "dark";

const FONT_SANS = "system-ui, -apple-system, Segoe UI, sans-serif";

const BASE_TOKENS: Readonly<Record<ArtifactThemeAppearance, Readonly<Record<string, string>>>> = {
  dark: {
    "--ork-background": "#0e1014",
    "--ork-foreground": "#e7e9ee",
    "--ork-muted": "#1c1f26",
    "--ork-muted-foreground": "#8d929e",
    "--ork-card": "#14161b",
    "--ork-card-foreground": "#e7e9ee",
    "--ork-border": "#262a32",
    "--ork-primary": "#3b82f6",
    "--ork-primary-foreground": "#ffffff",
    "--ork-accent": "#23262e",
    "--ork-accent-foreground": "#f2f4f8",
    "--ork-destructive": "#e5534b",
    "--ork-success": "#5ee39b",
    "--ork-ring": "#3b82f6",
    "--ork-font-sans": FONT_SANS,
  },
  light: {
    "--ork-background": "#ffffff",
    "--ork-foreground": "#16181d",
    "--ork-muted": "#f1f3f6",
    "--ork-muted-foreground": "#5b6270",
    "--ork-card": "#f8f9fb",
    "--ork-card-foreground": "#16181d",
    "--ork-border": "#d9dde4",
    "--ork-primary": "#1d5fd6",
    "--ork-primary-foreground": "#ffffff",
    "--ork-accent": "#e8ebf0",
    "--ork-accent-foreground": "#16181d",
    "--ork-destructive": "#c2322b",
    "--ork-success": "#15803d",
    "--ork-ring": "#1d5fd6",
    "--ork-font-sans": FONT_SANS,
  },
};

/** `--ork-chart-1` onwards: the native chart palette of one appearance. */
export function artifactChartTokens(appearance: ArtifactThemeAppearance): Record<string, string> {
  return Object.fromEntries(
    CHART_PALETTE[appearance].map((color, index) => [`--ork-chart-${index + 1}`, color]),
  );
}

/** Every `--ork-*` token at its default value for one appearance. */
export function artifactThemeDefaults(appearance: ArtifactThemeAppearance): Record<string, string> {
  return { ...BASE_TOKENS[appearance], ...artifactChartTokens(appearance) };
}

/** A page that names a token follows the theme; one that names none keeps its own colours. */
export function artifactUsesTheme(html: string): boolean {
  return html.includes("--ork-");
}

/**
 * Defaults for a page that sits directly in the reply: no margin, no
 * background, the application's text colour and font. Zero specificity, so any
 * authored rule wins.
 */
export const ARTIFACT_THEMED_BASE_STYLE =
  ":where(html){color:var(--ork-foreground,CanvasText);font-family:var(--ork-font-sans,system-ui,sans-serif)}" +
  ":where(body){margin:0}" +
  ":where(a){color:var(--ork-primary,LinkText)}";

/**
 * For a static page that names no token: an opaque canvas in the appearance it
 * was verified under, because inheriting another theme could make its own
 * colours unreadable.
 */
export const ARTIFACT_VERIFIED_BASE_STYLE =
  ":where(html){background:Canvas;color:CanvasText;font-family:system-ui,-apple-system,sans-serif}";

/**
 * How a static page's frame fits content to the reply's width. Zero
 * specificity: authored CSS always wins over it.
 */
export const ARTIFACT_STATIC_LAYOUT_STYLE =
  ":where(html){-webkit-text-size-adjust:100%;overflow-wrap:break-word}" +
  ":where(img,video){max-width:100%;height:auto}" +
  ":where(svg){max-width:100%}";

/** What a static page is laid out and coloured with, before its own CSS. */
export function staticArtifactBaseStyle(html: string): string {
  return (
    ARTIFACT_STATIC_LAYOUT_STYLE +
    (artifactUsesTheme(html) ? ARTIFACT_THEMED_BASE_STYLE : ARTIFACT_VERIFIED_BASE_STYLE)
  );
}

/**
 * The style a prepared interactive document starts with. The dark defaults
 * apply until the host sends its own tokens, which land as inline properties
 * and win. The application is dark, so a script that samples a token once at
 * startup is right there; a light preview or PDF replaces these before the
 * first script runs (`artifactInitialThemeStyle`), so the prepared bytes stay
 * the same in every appearance.
 */
export function artifactDocumentBaseStyle(): string {
  return (
    artifactInitialThemeStyle("dark") +
    `:where(html){font-size:14px;line-height:1.5;-webkit-text-size-adjust:100%}` +
    ARTIFACT_THEMED_BASE_STYLE +
    ":where(img,svg,video,canvas){max-width:100%}" +
    ":where(button,input,select,textarea){font:inherit}"
  );
}

/** Every token's default for one appearance, as the page's first theme. */
export function artifactInitialThemeStyle(appearance: ArtifactThemeAppearance): string {
  const tokens = Object.entries(artifactThemeDefaults(appearance))
    .map(([name, value]) => `${name}:${value}`)
    .join(";");
  return `:where(html){color-scheme:${appearance};${tokens}}`;
}
