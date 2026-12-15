// @effect-diagnostics globalTimers:off -- The isolated Electron preload waits for native key dispatch outside an Effect runtime.
/** Give tabs and terminals the entire keydown dispatch to claim Cmd+W. */
export function closeWindowIfUnhandled(
  event: Pick<
    KeyboardEvent,
    | "isTrusted"
    | "repeat"
    | "isComposing"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
    | "key"
    | "defaultPrevented"
  >,
  closeWindow: () => void,
): void {
  if (
    !event.isTrusted ||
    event.repeat ||
    event.isComposing ||
    !event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.key.toLowerCase() !== "w"
  ) {
    return;
  }
  // A microtask can run between listeners on trusted browser events.
  setTimeout(() => {
    if (!event.defaultPrevented) closeWindow();
  }, 0);
}
