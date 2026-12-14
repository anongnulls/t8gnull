import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export const LinuxBrowserSecretPath = Context.Reference<string | undefined>(
  "@t3tools/desktop/preview/BrowserImport/LinuxBrowserSecretPath",
  { defaultValue: () => undefined },
);

export const layer = Layer.succeed(LinuxBrowserSecretPath, undefined);
