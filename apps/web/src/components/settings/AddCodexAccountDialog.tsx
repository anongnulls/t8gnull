import {
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { MultipleAccountsNote } from "./MultipleAccountsNote";
import { SettingsRow } from "./settingsLayout";

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");

export function AddCodexAccountDialog({
  environmentId,
  onClose,
  onBackToCli,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly onBackToCli: () => void;
  readonly onAccountCreated?:
    | ((instanceId: ProviderInstanceId, displayName: string) => void)
    | undefined;
  readonly renderSetup: (instanceId: ProviderInstanceId, provider: ServerProvider) => ReactNode;
}) {
  const gt = useGT();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={gt`Add Codex account`}
          description={gt`Configure each Codex account using your local Codex CLI and an isolated provider home directory.`}
        />
        <WizardPanel>
          <div className="grid gap-3">
            <SettingsRow
              title={gt`Codex CLI setup`}
              description={gt`Managed ChatGPT sign-in is unavailable in this source-only build because the managed token helper is stripped. Return to the provider form to choose your local Codex CLI and review its isolated home path before signing in.`}
              control={
                <Button type="button" size="sm" variant="default" onClick={onBackToCli}>
                  <T>Back to CLI setup</T>
                </Button>
              }
            />
            <MultipleAccountsNote environmentId={environmentId} driver={CODEX_DRIVER_KIND} />
          </div>
        </WizardPanel>
        <WizardFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Close</T>
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
