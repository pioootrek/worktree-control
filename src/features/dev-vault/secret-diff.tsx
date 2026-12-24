"use client";

import { Eye, EyeOff } from "lucide-react";

import { FieldDiffView } from "@/components/diff-view";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { differing, type VaultValues } from "./vault-model";

/** The variables in which two states of an entry differ; their values only while `shown`. */
export function SecretDiff({ label, before, after, beforeLabel, afterLabel, shown, onShow }: {
  label: string;
  before: VaultValues;
  after: VaultValues;
  beforeLabel: string;
  afterLabel: string;
  shown: boolean;
  onShow: (shown: boolean) => void;
}) {
  const { t } = useI18n();
  const { names, ...sides } = differing(before, after);
  return (
    <div className="grid min-w-0 gap-2">
      <FieldDiffView label={label} beforeLabel={beforeLabel} afterLabel={afterLabel} before={sides.before} after={sides.after} masked={shown ? [] : names} />
      {names.length > 0 && (
        <Button type="button" variant="outline" size="sm" className="w-fit" aria-pressed={shown} onClick={() => onShow(!shown)}>
          {shown ? <EyeOff aria-hidden /> : <Eye aria-hidden />}{t(shown ? "vault.hideAll" : "vault.showAll")}
        </Button>
      )}
    </div>
  );
}
