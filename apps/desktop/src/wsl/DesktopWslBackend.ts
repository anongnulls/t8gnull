import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const WSL_INSTANCE_ID_PREFIX = "wsl:";

/** t8gnull disabled stub: WSL backend is removed (macOS + Linux only). */
export class DesktopWslBackend extends Context.Service<
  DesktopWslBackend,
  {
    readonly reconcile: Effect.Effect<void>;
    readonly lastPreflightError: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/wsl/DesktopWslBackend") {}

export const layer = Layer.succeed(
  DesktopWslBackend,
  DesktopWslBackend.of({
    reconcile: Effect.void,
    lastPreflightError: Effect.succeedNone,
  }),
);
