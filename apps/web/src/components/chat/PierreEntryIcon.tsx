import { FileIcon, FolderIcon } from "lucide-react";
import { memo } from "react";

import { ensurePierreIconSprite, resolvePierreIconForEntry } from "../../pierre-icons";
import { cn } from "~/lib/utils";

const MONO_PRIMARY = ["#141414", "#ebebeb"] as const;
const MONO_SECONDARY = ["#525252", "#b0b0b0"] as const;
const MONO_MUTED = ["#737373", "#787878"] as const;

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
  const icon = resolvePierreIconForEntry(props.pathValue, props.kind, props.mimeType);

  if (!icon) {
    return props.kind === "directory" ? (
      <FolderIcon className={cn("size-4 text-icon-muted", props.className)} />
    ) : (
      <FileIcon className={cn("size-4 text-icon-muted", props.className)} />
    );
  }

  const colors = ICON_COLORS[icon.token ?? "default"] ?? ICON_COLORS.default;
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
