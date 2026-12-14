// PasskeyBridge is permanently disabled in t8gnull (zero electron-webauthn native dependency).
export type PasskeyCeremonyResult =
  | { readonly success: true; readonly data: Record<string, unknown> }
  | { readonly success: false; readonly error: string };

export function installPasskeyBridge(
  _invoke?: (channel: string, publicKey: unknown) => Promise<unknown>,
): void {
  // Intentionally disabled in t8gnull.
}
