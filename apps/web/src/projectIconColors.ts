import type { ProjectIconColor } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

export const PROJECT_ICON_COLORS: ReadonlyArray<{
  readonly value: ProjectIconColor;
  readonly label: string | Msg;
  readonly className: string;
  readonly swatchClassName: string;
}> = [
  {
    value: "gray",
    label: msg({ context: "colour name, project icon colour" })`Gray`,
    className: "text-neutral-600 dark:text-neutral-400",
    swatchClassName: "bg-neutral-500",
  },
  {
    value: "red",
    label: msg({ context: "colour name, project icon colour" })`Red`,
    className: "text-neutral-900 dark:text-neutral-100",
    swatchClassName: "bg-neutral-900 dark:bg-neutral-100",
  },
  {
    value: "orange",
    label: msg({ context: "colour name, project icon colour" })`Orange`,
    className: "text-neutral-800 dark:text-neutral-200",
    swatchClassName: "bg-neutral-800 dark:bg-neutral-200",
  },
  {
    value: "amber",
    label: msg({ context: "colour name, project icon colour" })`Amber`,
    className: "text-neutral-700 dark:text-neutral-300",
    swatchClassName: "bg-neutral-700 dark:bg-neutral-300",
  },
  {
    value: "yellow",
    label: msg({ context: "colour name, project icon colour" })`Yellow`,
    className: "text-neutral-600 dark:text-neutral-400",
    swatchClassName: "bg-neutral-600 dark:bg-neutral-400",
  },
  {
    value: "lime",
    label: msg({ context: "colour name, project icon colour" })`Lime`,
    className: "text-neutral-700 dark:text-neutral-300",
    swatchClassName: "bg-neutral-700 dark:bg-neutral-300",
  },
  {
    value: "green",
    label: msg({ context: "colour name, project icon colour" })`Green`,
    className: "text-neutral-800 dark:text-neutral-200",
    swatchClassName: "bg-neutral-800 dark:bg-neutral-200",
  },
  {
    value: "emerald",
    label: msg({ context: "colour name, project icon colour" })`Emerald`,
    className: "text-neutral-900 dark:text-neutral-100",
    swatchClassName: "bg-neutral-900 dark:bg-neutral-100",
  },
  {
    value: "teal",
    label: msg({ context: "colour name, project icon colour" })`Teal`,
    className: "text-neutral-700 dark:text-neutral-300",
    swatchClassName: "bg-neutral-700 dark:bg-neutral-300",
  },
  {
    value: "cyan",
    label: msg({ context: "colour name, project icon colour" })`Cyan`,
    className: "text-neutral-600 dark:text-neutral-400",
    swatchClassName: "bg-neutral-600 dark:bg-neutral-400",
  },
  {
    value: "sky",
    label: msg({ context: "colour name, project icon colour" })`Sky`,
    className: "text-neutral-700 dark:text-neutral-300",
    swatchClassName: "bg-neutral-700 dark:bg-neutral-300",
  },
  {
    value: "blue",
    label: msg({ context: "colour name, project icon colour" })`Blue`,
    className: "text-neutral-800 dark:text-neutral-200",
    swatchClassName: "bg-neutral-800 dark:bg-neutral-200",
  },
  {
    value: "indigo",
    label: msg({ context: "colour name, project icon colour" })`Indigo`,
    className: "text-neutral-900 dark:text-neutral-100",
    swatchClassName: "bg-neutral-900 dark:bg-neutral-100",
  },
  {
    value: "violet",
    label: msg({ context: "colour name, project icon colour" })`Violet`,
    className: "text-neutral-800 dark:text-neutral-200",
    swatchClassName: "bg-neutral-800 dark:bg-neutral-200",
  },
  {
    value: "purple",
    label: msg({ context: "colour name, project icon colour" })`Purple`,
    className: "text-neutral-700 dark:text-neutral-300",
    swatchClassName: "bg-neutral-700 dark:bg-neutral-300",
  },
  {
    value: "fuchsia",
    label: msg({ context: "colour name, project icon colour" })`Fuchsia`,
    className: "text-neutral-600 dark:text-neutral-400",
    swatchClassName: "bg-neutral-600 dark:bg-neutral-400",
  },
  {
    value: "pink",
    label: msg({ context: "colour name, project icon colour" })`Pink`,
    className: "text-neutral-700 dark:text-neutral-300",
    swatchClassName: "bg-neutral-700 dark:bg-neutral-300",
  },
  {
    value: "rose",
    label: msg({ context: "colour name, project icon colour" })`Rose`,
    className: "text-neutral-800 dark:text-neutral-200",
    swatchClassName: "bg-neutral-800 dark:bg-neutral-200",
  },
];

const PROJECT_ICON_COLOR_CLASSES = Object.fromEntries(
  PROJECT_ICON_COLORS.map(({ value, className }) => [value, className]),
) as Record<ProjectIconColor, string>;

export function projectIconColorClassName(color: ProjectIconColor): string {
  return PROJECT_ICON_COLOR_CLASSES[color];
}
