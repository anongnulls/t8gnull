import { FileIcon, FolderIcon } from "lucide-react";
import { memo } from "react";

import { ensurePierreIconSprite, resolvePierreIconForEntry } from "../../pierre-icons";
import { useIsMonochromeTheme } from "../../hooks/useTheme";
import { cn } from "~/lib/utils";

const MONO_PRIMARY = ["#141414", "#ebebeb"] as const;
const MONO_SECONDARY = ["#525252", "#b0b0b0"] as const;
const MONO_MUTED = ["#737373", "#787878"] as const;

const CHROMATIC_ICON_COLORS: Record<string, readonly [light: string, dark: string]> = {
  astro: ["#e33182", "#ff5d01"],
  babel: ["#c29d1c", "#f5da55"],
  bash: ["#16a34a", "#4ade80"],
  biome: ["#2563eb", "#60a5fa"],
  bootstrap: ["#7952b3", "#a78bfa"],
  bun: ["#b45309", "#fbf0df"],
  c: ["#2563eb", "#60a5fa"],
  claude: ["#c2410c", "#d97757"],
  cpp: ["#1d4ed8", "#60a5fa"],
  css: ["#2563eb", "#38bdf8"],
  database: ["#0d9488", "#2dd4bf"],
  docker: ["#0284c7", "#38bdf8"],
  eslint: ["#4f46e5", "#818cf8"],
  git: ["#dc2626", "#f05032"],
  go: ["#0891b2", "#22d3ee"],
  graphql: ["#db2777", "#f472b6"],
  html: ["#ea580c", "#fb923c"],
  javascript: ["#ca8a04", "#facc15"],
  json: ["#d97706", "#fbbf24"],
  markdown: ["#2563eb", "#60a5fa"],
  mcp: ["#0f766e", "#2dd4bf"],
  npm: ["#dc2626", "#f87171"],
  python: ["#2563eb", "#60a5fa"],
  react: ["#0284c7", "#38bdf8"],
  ruby: ["#dc2626", "#f87171"],
  rust: ["#c2410c", "#fb923c"],
  sass: ["#db2777", "#f472b6"],
  svelte: ["#ea580c", "#ff3e00"],
  swift: ["#ea580c", "#fb923c"],
  tailwind: ["#0891b2", "#38bdf8"],
  terraform: ["#7c3aed", "#a78bfa"],
  typescript: ["#2563eb", "#3178c6"],
  vite: ["#7c3aed", "#a78bfa"],
  vue: ["#16a34a", "#42b883"],
  wasm: ["#4f46e5", "#818cf8"],
  webpack: ["#0284c7", "#38bdf8"],
  yml: ["#dc2626", "#f87171"],
  zig: ["#d97706", "#f7a41d"],
};

const ICON_COLORS: Record<string, readonly [light: string, dark: string]> = {
  astro: MONO_SECONDARY,
  babel: MONO_MUTED,
  bash: MONO_PRIMARY,
  biome: MONO_MUTED,
  bootstrap: MONO_SECONDARY,
  browserslist: MONO_MUTED,
  bun: MONO_PRIMARY,
  c: MONO_PRIMARY,
  claude: MONO_PRIMARY,
  cpp: MONO_PRIMARY,
  css: MONO_SECONDARY,
  database: MONO_SECONDARY,
  default: MONO_MUTED,
  docker: MONO_SECONDARY,
  eslint: MONO_MUTED,
  git: MONO_SECONDARY,
  go: MONO_PRIMARY,
  graphql: MONO_SECONDARY,
  html: MONO_SECONDARY,
  image: MONO_MUTED,
  javascript: MONO_PRIMARY,
  json: MONO_MUTED,
  markdown: MONO_PRIMARY,
  mcp: MONO_PRIMARY,
  nextjs: MONO_SECONDARY,
  npm: MONO_MUTED,
  oxc: MONO_MUTED,
  postcss: MONO_MUTED,
  prettier: MONO_MUTED,
  python: MONO_PRIMARY,
  react: MONO_PRIMARY,
  ruby: MONO_PRIMARY,
  rust: MONO_PRIMARY,
  sass: MONO_SECONDARY,
  stylelint: MONO_MUTED,
  svelte: MONO_PRIMARY,
  svg: MONO_MUTED,
  svgo: MONO_MUTED,
  swift: MONO_PRIMARY,
  table: MONO_SECONDARY,
  tailwind: MONO_SECONDARY,
  terraform: MONO_SECONDARY,
  text: MONO_MUTED,
  typescript: MONO_PRIMARY,
  vite: MONO_SECONDARY,
  vscode: MONO_MUTED,
  vue: MONO_PRIMARY,
  wasm: MONO_SECONDARY,
  webpack: MONO_MUTED,
  yml: MONO_MUTED,
  zig: MONO_PRIMARY,
  zip: MONO_MUTED,
};

// Every icon references the one shared sprite, so it is in the document before any renders.
ensurePierreIconSprite();

export const PierreEntryIcon = memo(function PierreEntryIcon(props: {
  pathValue: string;
  kind: "file" | "directory";
  mimeType?: string | undefined;
  theme: "light" | "dark";
  className?: string;
}) {
  const monochrome = useIsMonochromeTheme();
  const icon = resolvePierreIconForEntry(props.pathValue, props.kind, props.mimeType);

  if (!icon) {
    return props.kind === "directory" ? (
      <FolderIcon className={cn("size-4 text-icon-muted", props.className)} />
    ) : (
      <FileIcon className={cn("size-4 text-icon-muted", props.className)} />
    );
  }

  const colors = monochrome
    ? (ICON_COLORS[icon.token ?? "default"] ?? ICON_COLORS.default)
    : (CHROMATIC_ICON_COLORS[icon.token ?? ""] ??
        ICON_COLORS[icon.token ?? "default"] ??
        ICON_COLORS.default);
  return (
    <svg
      aria-hidden="true"
      data-pierre-icon={icon.name}
      data-icon-token={icon.token}
      className={cn("size-4 shrink-0", props.className)}
      style={{ color: colors?.[props.theme === "light" ? 0 : 1] }}
      viewBox="0 0 16 16"
    >
      <use href={`#${icon.name}`} />
    </svg>
  );
});
