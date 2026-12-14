import { getDefaultLocalVault } from "@t3tools/shared/security/localVault";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Local encrypted vault failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Local encrypted vault failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Local encrypted vault failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

/**
 * t8gnull completely decouples secret storage from Electron.safeStorage / Apple Keychain
 * so ad-hoc/unsigned macOS builds never trigger Keychain password prompts or lose saved SSH profiles.
 * Backed by our honest two-mode AES-256-GCM LocalVault (0700/0600 keyfile, systemd-creds, or optional passphrase).
 */
export const make = Effect.succeed(
  ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.succeed(true),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function* (value: string) {
      return yield* Effect.try({
        try: () => getDefaultLocalVault().encryptString(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function* (value: Uint8Array) {
      return yield* Effect.try({
        try: () => getDefaultLocalVault().decryptString(value),
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      });
    }),
    selectedStorageBackend: Effect.sync(() => Option.some(`t8gnull-local-vault:${getDefaultLocalVault().status().mode}`)),
  }),
);

export const layer = Layer.effect(ElectronSafeStorage, make);
