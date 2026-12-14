import type {
  BrowserImportInput,
  BrowserImportResult,
  BrowserImportSource,
} from "@t3tools/contracts";
import {
  BrowserImportFailureReason,
  type ManagedPolicyDocument,
  managedPolicyDeniedMessage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";
import type * as BrowserSession from "../BrowserSession.ts";

export class BrowserImportFailedError extends Schema.TaggedError<BrowserImportFailedError>()(
  "BrowserImportFailedError",
  {
    sourceId: Schema.String,
    reason: BrowserImportFailureReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Importing cookies from ${this.sourceId} failed: ${this.reason}.`;
  }
}

export class BrowserImportPolicyError extends Schema.TaggedError<BrowserImportPolicyError>()(
  "BrowserImportPolicyError",
  {
    policyPath: Schema.String,
    organization: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.organization === undefined
      ? `The managed policy at ${this.policyPath} could not be read, so importing browser cookies is not allowed.`
      : managedPolicyDeniedMessage(this.organization, "importing browser cookies");
  }
}

export const checkBrowserImportPolicy = Effect.fn("BrowserImport.checkPolicy")(function* <R>(
  readPolicy: Effect.Effect<
    { readonly source: string; readonly document: ManagedPolicyDocument } | undefined,
    ManagedPolicyFileError,
    R
  >,
) {
  const policy = yield* readPolicy.pipe(
    Effect.mapError((cause) => new BrowserImportPolicyError({ policyPath: cause.path, cause })),
  );
  if (policy?.document.limits?.browserCookieImport === false) {
    return yield* new BrowserImportPolicyError({
      policyPath: policy.source,
      organization: policy.document.organization,
    });
  }
});

export class BrowserCookieWriteError extends Schema.TaggedError<BrowserCookieWriteError>()(
  "BrowserCookieWriteError",
  {
    url: Schema.String,
    cookieName: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not write imported cookie ${this.cookieName} for ${this.url}.`;
  }
}

export class BrowserImport extends Context.Service<
  BrowserImport,
  {
    readonly listSources: Effect.Effect<ReadonlyArray<BrowserImportSource>>;
    readonly importCookies: (input: {
      readonly input: BrowserImportInput;
      readonly scope: string;
      readonly persistent: boolean;
      readonly namespace?: BrowserSession.BrowserSessionPartitionNamespace;
      readonly allowedDomains?: ReadonlyArray<string>;
    }) => Effect.Effect<BrowserImportResult, BrowserImportFailedError | BrowserImportPolicyError>;
  }
>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- Compile-time alias stub must share BrowserImport service key.
  "@t3tools/desktop/preview/BrowserImport/BrowserImport",
) {}

const disabledImportCookies = Effect.fn("BrowserImport.importCookies")(function* (input: {
  readonly input: BrowserImportInput;
  readonly scope: string;
  readonly persistent: boolean;
  readonly namespace?: BrowserSession.BrowserSessionPartitionNamespace;
  readonly allowedDomains?: ReadonlyArray<string>;
}) {
  return yield* new BrowserImportFailedError({
    sourceId: input.input.sourceId,
    reason: "unsupportedPlatform",
    cause: new Error(
      "BrowserImport was disabled at compile time (T8GNULL_DISABLE_BROWSER_IMPORT=1).",
    ),
  });
});

export const make = Effect.succeed(
  BrowserImport.of({
    listSources: Effect.succeed([] as ReadonlyArray<BrowserImportSource>),
    importCookies: disabledImportCookies,
  }),
);

export const layer = Layer.effect(BrowserImport, make);
