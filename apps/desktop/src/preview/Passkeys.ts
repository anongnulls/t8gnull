import type { Session, WebContents } from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class PreviewPasskeysConfigureError extends Schema.TaggedError<PreviewPasskeysConfigureError>()(
  "PreviewPasskeysConfigureError",
  {
    keychainAccessGroup: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Preview passkeys are permanently disabled in t8gnull (${this.keychainAccessGroup}).`;
  }
}

export class PreviewPasskeys extends Context.Service<
  PreviewPasskeys,
  {
    readonly bridgeEnabled: boolean;
    readonly configure: Effect.Effect<void>;
    readonly installSessionHandlers: (session: Session) => void;
    readonly attachGuest: (guest: WebContents) => () => void;
  }
>()("@t3tools/desktop/preview/Passkeys/PreviewPasskeys") {}

/** t8gnull security policy: PasskeyBridge is permanently disabled (Keychain-free unsigned posture). */
export const layer = Layer.succeed(
  PreviewPasskeys,
  PreviewPasskeys.of({
    bridgeEnabled: false,
    configure: Effect.void,
    installSessionHandlers: (_session: Session) => {},
    attachGuest: (_guest: WebContents) => () => {},
  }),
);
