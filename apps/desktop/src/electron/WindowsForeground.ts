// Windows-only foreground activation is removed in t8gnull (macOS + Linux only, zero ffi-rs).

export interface WindowsForegroundApi {
  readonly getCurrentThreadId: () => number;
  readonly getForegroundWindow: () => bigint;
  readonly getWindowClassName: (windowHandle: bigint) => string;
  readonly getWindowThreadId: (windowHandle: bigint) => number;
  readonly getWindowThreadAndProcessId: (windowHandle: bigint) => {
    readonly threadId: number;
    readonly processId: number;
  };
  readonly getWindowText: (windowHandle: bigint) => string;
  readonly getWindowRect: (
    windowHandle: bigint,
  ) =>
    | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    | undefined;
  readonly getProcessImagePath: (processId: number) => string;
  readonly isKeyDown: (virtualKey: number) => boolean;
  readonly attachThreadInput: (
    sourceThreadId: number,
    targetThreadId: number,
    attach: boolean,
  ) => boolean;
  readonly setForegroundWindow: (windowHandle: bigint) => boolean;
}

export function activateWindowsForegroundWithApi(
  _handleBuffer: Buffer,
  _api: WindowsForegroundApi,
): boolean {
  return false;
}

export function loadWindowsForegroundApi(): Promise<WindowsForegroundApi> {
  return Promise.reject(new Error("Windows foreground API is unavailable in t8gnull."));
}

export async function activateWindowsForeground(_handleBuffer: Buffer): Promise<boolean> {
  return false;
}

export async function isWindowsShellHostedForeground(): Promise<boolean> {
  return false;
}
