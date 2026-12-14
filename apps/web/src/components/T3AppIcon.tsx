export function T3AppIcon(props: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 64 64" fill="none" aria-hidden="true" className={props.className}>
      <rect width="64" height="64" rx="14" className="fill-background" />
      <path
        d="M44.5 20.5A17 17 0 1 0 49 32"
        className="stroke-foreground"
        strokeWidth="5.5"
        strokeLinecap="round"
      />
      <circle cx="47.5" cy="21.5" r="3.2" className="fill-primary" />
    </svg>
  );
}
