import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export type WslServerTreeResult =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly reason: string; readonly fatal: boolean };

export class DesktopWslServerTreeExtractError extends Schema.TaggedError<DesktopWslServerTreeExtractError>()(
  "DesktopWslServerTreeExtractError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

/** t8gnull disabled stub: WSL server tree is removed (macOS + Linux only). */
export class DesktopWslServerTree extends Context.Service<
  DesktopWslServerTree,
  {
    readonly ensure: Effect.Effect<WslServerTreeResult>;
    readonly cleanupLegacy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/wsl/DesktopWslServerTree") {}

export const make = Effect.succeed(
  DesktopWslServerTree.of({
    ensure: Effect.succeed({
      ok: false,
      reason: "WSL is disabled in t8gnull.",
      fatal: true,
    } as const),
    cleanupLegacy: Effect.void,
  }),
);

export const layer = Layer.effect(DesktopWslServerTree, make);

export interface DesktopWslServerTreeTestStub {
  readonly result?: WslServerTreeResult;
  readonly ensure?: Effect.Effect<WslServerTreeResult>;
  readonly cleanupLegacy?: Effect.Effect<void>;
}
export const layerTest = (_stub: DesktopWslServerTreeTestStub = {}) => layer;
