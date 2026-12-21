"use client";

import { LoaderCircle } from "lucide-react";
import { type FormEvent, type RefObject, useId, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { DirectoryPicker, type DirectoryPickerAccess } from "@/features/projects/directory-picker";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import {
  EMPTY_REGISTRATION, FIELD_ERROR_KEYS, validateAttach, validateCreate,
  type AttachInput, type CreateInput, type FieldErrors, type FormField, type Hint, type RegistrationDraft,
} from "@/features/projects/project-management-model";
import { useI18n } from "@/i18n/provider";
import type { LaunchPreset } from "@/shared/contracts";
import { PROJECT_NAME_MAX_LENGTH, REGISTRATION_NAME_MAX_LENGTH } from "@/shared/contracts/project-mutations";

/**
 * The create and attach forms of the project management dialog. Drafts live
 * in component state only, so they end with the view, the dialog or the
 * session that mounted them; nothing is stored. Validation mirrors the
 * input contract and runs on submit; the controller still decides.
 *
 * The installation dashboard browses the controller's directories
 * (`DirectoryPicker`): with the installation token in token mode, with no
 * credential in open mode. Every other credential (a cookie account, an
 * agent) types the absolute path: the directory browser is not part of the
 * operations surface.
 */

const PRESETS: readonly LaunchPreset[] = ["auto", "node", "django", "none", "godot-web"];

/** The field that should take focus after a refused submit: the first invalid one in display order. */
const FIELD_ORDER: readonly FormField[] = ["name", "repositoryPath", "port"];

function focusFirstInvalid(errors: FieldErrors, ids: Record<FormField, string>) {
  const field = FIELD_ORDER.find(name => errors[name] !== undefined);
  if (field) document.getElementById(ids[field])?.focus();
}

function FieldMessage({ id, error }: { id: string; error: FieldErrors[FormField] }) {
  const { t } = useI18n();
  if (!error) return null;
  return <p id={id} className="text-sm text-destructive">{t(FIELD_ERROR_KEYS[error])}</p>;
}

/** The installation dashboard's credential, token or open, which browses; null for every credential that types the path. */
function browseAccess(credential: ProjectReadCredential): DirectoryPickerAccess | null {
  return credential.kind === "installation" || credential.kind === "open" ? credential : null;
}

/** Repository path, optional port and launch preset of one registration. */
function RegistrationFields({ credential, draft, onChange, errors, ids, disabled }: {
  credential: ProjectReadCredential;
  draft: RegistrationDraft;
  onChange: (draft: RegistrationDraft) => void;
  errors: FieldErrors;
  ids: Record<FormField, string>;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const browse = browseAccess(credential);
  const describedPath = [`${ids.repositoryPath}-hint`, errors.repositoryPath ? `${ids.repositoryPath}-error` : null].filter(Boolean).join(" ");
  const describedPort = [`${ids.port}-hint`, errors.port ? `${ids.port}-error` : null].filter(Boolean).join(" ");
  return (
    <fieldset className="grid min-w-0 gap-4" disabled={disabled}>
      <div className="grid min-w-0 gap-2">
        <Label htmlFor={ids.repositoryPath}>{t("add.repositoryPath")}</Label>
        {browse
          ? <DirectoryPicker access={browse} value={draft.repositoryPath} onChange={repositoryPath => onChange({ ...draft, repositoryPath })} />
          : (
            <Input id={ids.repositoryPath} name="repositoryPath" value={draft.repositoryPath} autoComplete="off" spellCheck={false}
              placeholder="/home/me/code/app" className="font-mono" aria-invalid={errors.repositoryPath ? true : undefined}
              aria-describedby={describedPath} onChange={event => onChange({ ...draft, repositoryPath: event.target.value })} />
          )}
        <p id={`${ids.repositoryPath}-hint`} className="text-xs text-muted-foreground">
          {t(browse ? "projectManage.pathHintBrowse" : "projectManage.pathHintTyped")}
        </p>
        <FieldMessage id={`${ids.repositoryPath}-error`} error={errors.repositoryPath} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={ids.port}>{t("add.port")}</Label>
          <Input id={ids.port} name="port" inputMode="numeric" autoComplete="off" value={draft.port} placeholder={t("projectManage.portAutomatic")}
            aria-invalid={errors.port ? true : undefined} aria-describedby={describedPort}
            onChange={event => onChange({ ...draft, port: event.target.value })} />
          <p id={`${ids.port}-hint`} className="text-xs text-muted-foreground">{t("projectManage.portHint")}</p>
          <FieldMessage id={`${ids.port}-error`} error={errors.port} />
        </div>
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={`${ids.port}-preset`}>{t("add.preset")}</Label>
          <Select value={draft.launchPreset} onValueChange={value => onChange({ ...draft, launchPreset: value as LaunchPreset })} disabled={disabled}>
            <SelectTrigger id={`${ids.port}-preset`} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {PRESETS.map(preset => <SelectItem key={preset} value={preset}>{t(`preset.${preset}`)}</SelectItem>)}
            </SelectContent>
          </Select>
          {draft.launchPreset === "godot-web" && <p className="text-xs text-muted-foreground">{t("projectManage.godotDefault")}</p>}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t("add.commandHint")}</p>
    </fieldset>
  );
}

function useFieldIds(): Record<FormField, string> {
  const base = useId();
  return { name: `${base}-name`, repositoryPath: `${base}-path`, port: `${base}-port` };
}

/** The ids the installation picker fixes for its own input. */
function pathId(credential: ProjectReadCredential, ids: Record<FormField, string>): Record<FormField, string> {
  return browseAccess(credential) ? { ...ids, repositoryPath: "repositoryPath" } : ids;
}

function HintNotice({ hint, denied, unknown }: { hint: Hint; denied: string; unknown: string }) {
  if (hint === "allowed") return null;
  return (
    <Alert variant={hint === "denied" ? "destructive" : "default"}>
      <AlertDescription>{hint === "denied" ? denied : unknown}</AlertDescription>
    </Alert>
  );
}

function FormActions({ pending, submitLabel, onCancel, disabled }: { pending: boolean; submitLabel: string; onCancel: () => void; disabled: boolean }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>{t("common.cancel")}</Button>
      <Button type="submit" disabled={pending || disabled} aria-disabled={pending || disabled}>
        {pending && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{submitLabel}
      </Button>
    </div>
  );
}

/** `project.create`, with its first repository by default (the former Add project flow) or bare. */
export function CreateProjectForm({ credential, hint, pending, headingRef, onSubmit, onCancel }: {
  credential: ProjectReadCredential;
  hint: Hint;
  pending: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSubmit: (input: CreateInput) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const ids = pathId(credential, useFieldIds());
  const switchId = useId();
  const [name, setName] = useState("");
  const [withRepository, setWithRepository] = useState(true);
  const [draft, setDraft] = useState<RegistrationDraft>(EMPTY_REGISTRATION);
  const [errors, setErrors] = useState<FieldErrors>({});

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || hint === "denied") return;
    const result = validateCreate(name, withRepository ? draft : null);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirstInvalid(result.errors, ids);
      return;
    }
    setErrors({});
    onSubmit(result.input);
  };
  const nameDescribed = [`${ids.name}-hint`, errors.name ? `${ids.name}-error` : null].filter(Boolean).join(" ");

  return (
    <form className="grid min-w-0 gap-4" noValidate onSubmit={submit} aria-labelledby={`${ids.name}-heading`}>
      <div className="grid gap-1">
        <h3 id={`${ids.name}-heading`} ref={headingRef} tabIndex={-1} className="text-base font-medium outline-none">{t("add.trigger")}</h3>
        <p className="text-sm text-muted-foreground">{t("projectManage.createDescription")}</p>
      </div>
      <HintNotice hint={hint} denied={t("projectManage.createDenied")} unknown={t("projectManage.hintUnknown")} />
      <fieldset className="grid min-w-0 gap-4" disabled={pending}>
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={ids.name}>{t("add.name")}</Label>
          <Input id={ids.name} name="name" value={name} placeholder="Frontend" autoComplete="off"
            maxLength={withRepository ? REGISTRATION_NAME_MAX_LENGTH : PROJECT_NAME_MAX_LENGTH}
            aria-invalid={errors.name ? true : undefined} aria-describedby={nameDescribed} onChange={event => setName(event.target.value)} />
          <p id={`${ids.name}-hint`} className="text-xs text-muted-foreground">
            {t(withRepository ? "projectManage.nameHintRegistration" : "projectManage.nameHintProject")}
          </p>
          <FieldMessage id={`${ids.name}-error`} error={errors.name} />
        </div>
        <div className="flex items-start gap-3 rounded-lg border p-3">
          <Switch id={switchId} checked={withRepository} onCheckedChange={checked => { setWithRepository(checked); setErrors({}); }}
            aria-describedby={`${switchId}-hint`} />
          <div className="grid gap-1">
            <Label htmlFor={switchId}>{t("projectManage.withRepository")}</Label>
            <p id={`${switchId}-hint`} className="text-xs text-muted-foreground">
              {t(withRepository ? "projectManage.withRepositoryHint" : "projectManage.bareHint")}
            </p>
          </div>
        </div>
      </fieldset>
      {withRepository && <RegistrationFields credential={credential} draft={draft} onChange={setDraft} errors={errors} ids={ids} disabled={pending} />}
      <FormActions pending={pending} submitLabel={t("add.submit")} onCancel={onCancel} disabled={hint === "denied"} />
    </form>
  );
}

/** `registration.attach`: another repository of an existing, active project. */
export function AttachRepositoryForm({ credential, projectId, projectName, archived, hint, pending, headingRef, onSubmit, onCancel }: {
  credential: ProjectReadCredential;
  projectId: string;
  projectName: string;
  archived: boolean;
  hint: Hint;
  pending: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSubmit: (input: AttachInput) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const ids = pathId(credential, useFieldIds());
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<RegistrationDraft>(EMPTY_REGISTRATION);
  const [errors, setErrors] = useState<FieldErrors>({});
  const blocked = hint === "denied" || archived;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || blocked) return;
    const result = validateAttach(projectId, name, draft);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirstInvalid(result.errors, ids);
      return;
    }
    setErrors({});
    onSubmit(result.input);
  };
  const nameDescribed = errors.name ? `${ids.name}-error` : undefined;

  return (
    <form className="grid min-w-0 gap-4" noValidate onSubmit={submit} aria-labelledby={`${ids.name}-heading`}>
      <div className="grid gap-1">
        <h3 id={`${ids.name}-heading`} ref={headingRef} tabIndex={-1} className="text-base font-medium break-words outline-none">
          {t("projectManage.attachTitle", { name: projectName })}
        </h3>
        <p className="text-sm text-muted-foreground">{t("projectManage.attachDescription")}</p>
      </div>
      {archived && <Alert variant="destructive"><AlertDescription>{t("projectManage.attachArchived")}</AlertDescription></Alert>}
      <HintNotice hint={hint} denied={t("projectManage.manageDenied")} unknown={t("projectManage.hintUnknown")} />
      <fieldset className="grid min-w-0 gap-2" disabled={pending}>
        <Label htmlFor={ids.name}>{t("projectManage.registrationName")}</Label>
        <Input id={ids.name} name="name" value={name} autoComplete="off" maxLength={REGISTRATION_NAME_MAX_LENGTH}
          aria-invalid={errors.name ? true : undefined} aria-describedby={nameDescribed} onChange={event => setName(event.target.value)} />
        <FieldMessage id={`${ids.name}-error`} error={errors.name} />
      </fieldset>
      <RegistrationFields credential={credential} draft={draft} onChange={setDraft} errors={errors} ids={ids} disabled={pending} />
      <FormActions pending={pending} submitLabel={t("projectManage.attachSubmit")} onCancel={onCancel} disabled={blocked} />
    </form>
  );
}
