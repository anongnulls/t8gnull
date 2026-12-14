import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  T8GNULL_DEFAULT_THEME_ID,
  type ThemeColors,
} from "@t3tools/shared/themePalettes";
import type * as Electron from "electron";

export const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

type HelperColors = Pick<
  ThemeColors,
  | "canvas"
  | "text"
  | "secondaryLabel"
  | "secondary"
  | "secondaryForeground"
  | "accent"
  | "accentForeground"
>;

const variables = (colors: HelperColors) => `
  --bg: ${colors.canvas};
  --fg: ${colors.text};
  --detail: ${colors.secondaryLabel};
  --control: ${colors.secondary};
  --control-ink: ${colors.secondaryForeground};
  --primary: ${colors.accent};
  --primary-ink: ${colors.accentForeground};
`;

// These windows can open before the application renderer or its JavaScript is available.
export function helperPage(title: string, style: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(title)}</title><style>
:root { color-scheme: light dark; ${variables(T3_CODE_LIGHT_THEME_COLORS)} }
@media (prefers-color-scheme: dark) { :root { ${variables(T3_CODE_DARK_THEME_COLORS)} } }
* { box-sizing: border-box; accent-color: var(--primary); scrollbar-color: var(--detail) transparent; }
::selection { color: var(--primary-ink); background: var(--primary); }
body { margin: 0; color: var(--fg); background: var(--bg); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
h1, p { margin: 0; }
h1 { color: var(--heading, var(--primary)); font-size: 18px; font-weight: 600; }
[data-slot="button"] {
  display: inline-flex; align-items: center; justify-content: center;
  font: inherit; font-weight: 500; text-decoration: none; cursor: pointer;
  padding: 6px 12px; border: 0; border-radius: 10px;
  color: var(--control-ink); background: var(--control);
}
[data-slot="button"]:is(.primary, :hover, :focus-visible, :active) {
  color: var(--primary-ink); background: var(--primary); outline: none;
}
[data-slot="button"]:is(.primary, :hover, :focus-visible, :active)::selection {
  color: var(--primary); background: var(--primary-ink);
}
[data-slot="button"]:focus-visible { text-decoration: underline; text-underline-offset: 3px; }
${style}
</style></head><body>${body}</body></html>`;
}

export function helperButton(
  label: string,
  control:
    | { href: string; primary?: boolean }
    | { id: string; ariaLabel: string; draggable?: boolean },
): string {
  if ("href" in control) {
    return `<a data-slot="button" class="${control.primary ? "primary" : ""}" href="${escapeHtml(control.href)}">${escapeHtml(label)}</a>`;
  }
  return `<button data-slot="button" id="${escapeHtml(control.id)}" aria-label="${escapeHtml(control.ariaLabel)}" draggable="${control.draggable === true}">${escapeHtml(label)}</button>`;
}

const readPalette = `(() => {
  const root = document.documentElement;
  if (!root.dataset.themeId || root.dataset.themeId === "${T8GNULL_DEFAULT_THEME_ID}") return null;
  const color = (role) => root.style.getPropertyValue("--app-theme-" + role).trim();
  return {
    canvas: color("canvas"), text: color("text"), secondaryLabel: color("secondary-label"),
    secondary: color("secondary"), secondaryForeground: color("secondary-foreground"),
    accent: color("accent"), accentForeground: color("accent-foreground")
  };
})()`;

const color = /^(?:#[\da-f]{6}(?:[\da-f]{2})?|(?:oklch|rgba?)\([\d.,%+\- /]+\))$/i;

/** Follow a selected renderer palette without copying page CSS or requiring a working backend. */
export function bindHelperTheme(
  helper: Electron.BrowserWindow,
  owner: Electron.BrowserWindow | null,
) {
  if (!owner || owner.isDestroyed()) return;
  const source = owner.webContents;
  const target = helper.webContents;
  let inserted: string | undefined;
  let generation = 0;
  const refresh = async () => {
    const current = ++generation;
    try {
      const colors: HelperColors | null = await source.executeJavaScriptInIsolatedWorld(1003, [
        { code: readPalette },
      ]);
      if (current !== generation || target.isDestroyed()) return;
      const previous = inserted;
      const next =
        colors && Object.values(colors).every((value) => color.test(value))
          ? await target.insertCSS(`:root:root { ${variables(colors)} --heading: var(--fg); }`)
          : undefined;
      if (target.isDestroyed()) return;
      if (current !== generation) {
        if (next) await target.removeInsertedCSS(next);
        return;
      }
      inserted = next;
      if (previous) await target.removeInsertedCSS(previous);
    } catch {
      // The owner can be loading or closing. The system appearance still works without it.
    }
  };
  target.on("did-finish-load", refresh);
  source.on("did-change-theme-color", refresh);
  helper.once("closed", () => {
    ++generation;
    source.removeListener("did-change-theme-color", refresh);
  });
}
