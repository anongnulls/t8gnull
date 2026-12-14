// Windows/WSL is removed in t8gnull (macOS + Linux only).
export interface WslDistro {
  readonly name: string;
  readonly isDefault: boolean;
  readonly version: 1 | 2;
}

export interface WslConfig {
  readonly enabled: boolean;
  readonly distro: string | null;
}

export function parseWslDistroList(_stdout: Buffer): readonly WslDistro[] {
  return [];
}

export function extractDistroFromUncPath(_windowsPath: string): string | null {
  return null;
}

export function wslUncPathToLinuxPath(_windowsPath: string): string | null {
  return null;
}

export function resolveWslPickFolderDefaultPath(..._args: ReadonlyArray<unknown>): string | undefined {
  return undefined;
}

export function isValidDistroName(_value: string): boolean {
  return false;
}
