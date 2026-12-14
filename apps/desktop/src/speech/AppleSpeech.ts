import type { DesktopAppleSpeechResult } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const unavailable: DesktopAppleSpeechResult = { ok: false, code: "unavailable" };

/** t8gnull zero-speech stub for AppleSpeech. */
export class AppleSpeech extends Context.Service<
  AppleSpeech,
  {
    readonly supportedLocales: Effect.Effect<readonly string[]>;
    readonly prepare: (locale: string) => Effect.Effect<DesktopAppleSpeechResult>;
    readonly transcribe: (
      locale: string,
      pcm: Uint8Array,
    ) => Effect.Effect<DesktopAppleSpeechResult>;
  }
>()("@t3tools/desktop/speech/AppleSpeech") {}

export const layer = Layer.succeed(
  AppleSpeech,
  AppleSpeech.of({
    supportedLocales: Effect.succeed([]),
    prepare: Effect.fn("AppleSpeech.prepare")(() => Effect.succeed(unavailable)),
    transcribe: Effect.fn("AppleSpeech.transcribe")(() => Effect.succeed(unavailable)),
  }),
);
