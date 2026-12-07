import { createPatch } from "diff";
import { createSignal, For, Show, untrack } from "solid-js";
import type { SkillLibraryEntry, SkillScope } from "#domain/conversation/skill-library";
import { type SkillContent, skillContentInput } from "#domain/conversation/skills";
import { APIRequestError } from "../api-client";
import { plainErrorMessage } from "../command-error";
import { t, tRich } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { saveSkill } from "../server-functions/skills";
import { Checkbox } from "../ui/checkbox";
import { Input, Textarea } from "../ui/input";
import { ChoiceSelect } from "../ui/select";
import { SettingsDialog } from "../ui/settings-dialog";

async function readSkillAttachmentFile(
  file: File,
): Promise<{ path: string; body: string; encoding: "utf8" | "base64" }> {
  if (file.size > 700000) throw new Error(t("settingsOps.skillsErrAttachmentSize"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let body: string;
  let encoding: "utf8" | "base64" = "utf8";
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    body = btoa(binary);
    encoding = "base64";
  }
  return { path: `assets/${file.name.replace(/[^A-Za-z0-9_.-]/g, "-")}`, body, encoding };
}

function defaultSkillKey(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 64) || "custom-skill"
  );
}

export function SkillRevisionEditor(props: {
  content: SkillContent;
  entry?: SkillLibraryEntry | undefined;
  scope: SkillScope;
  projectId?: string | undefined;
  canManageProject: boolean;
  canManageSystem: boolean;
  warnings?: string[] | undefined;
  onSaved: (saved: { libraryId: string; revisionId: string; scope: SkillScope }) => void;
  onCancel: () => void;
  onDiscard?: (() => void) | undefined;
}) {
  // Seed the owned draft once; library refreshes must not overwrite unsaved edits.
  const initial = untrack(() => ({
    content: structuredClone(props.content),
    scope: props.entry?.scope ?? props.scope,
    reviewed: !props.warnings?.length,
    libraryId: props.entry?.id ?? crypto.randomUUID(),
    expectedRevision: props.entry?.revisions[0]?.revision ?? 0,
  }));
  const [draft, setDraft] = createSignal(initial.content);
  let currentDraft = initial.content;
  let draftVersion = 0;
  let expectedRevision = initial.expectedRevision;
  const [scope, setScope] = createSignal<SkillScope>(initial.scope);
  let currentScope = initial.scope;
  const [saveState, setSaveState] = createSignal<"idle" | "saving" | "saved" | "failed">("idle");
  const busy = () => saveState() === "saving";
  let saving = false;
  let attachmentReads = 0;
  const [attaching, setAttaching] = createSignal(false);
  const [saveNotice, setSaveNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [reviewed, setReviewed] = createSignal(initial.reviewed);
  const [compareOpen, setCompareOpen] = createSignal(false);
  const [sourceOpen, setSourceOpen] = createSignal(false);
  let pending:
    | {
        libraryId: string;
        revisionId: string;
        expectedRevision: number;
        scope: SkillScope;
        projectId?: string;
        content: SkillContent;
        draftVersion: number;
      }
    | undefined;
  const update = (patch: Partial<SkillContent>) => {
    currentDraft = { ...currentDraft, ...patch };
    draftVersion += 1;
    setDraft(currentDraft);
  };
  const changeScope = (value: SkillScope) => {
    if (pending || expectedRevision > 0 || props.entry) return;
    currentScope = value;
    setScope(value);
    draftVersion += 1;
  };
  async function attach(list: FileList | null) {
    if (!list?.length) return;
    attachmentReads += 1;
    setAttaching(true);
    try {
      const files: NonNullable<SkillContent["files"]> = [];
      for (const file of list) {
        const encoded = await readSkillAttachmentFile(file);
        if (files.some((value) => value.path === encoded.path))
          throw new Error(t("settingsOps.skillsErrAttachmentDuplicate", { name: file.name }));
        files.push(encoded);
      }
      // Commit the batch against the latest owned draft, not the pre-read file list.
      const existing = currentDraft.files ?? [];
      for (const file of files) {
        if (existing.some((value) => value.path === file.path))
          throw new Error(
            t("settingsOps.skillsErrAttachmentDuplicate", { name: file.path.slice(7) }),
          );
      }
      update({ files: [...existing, ...files] });
      setError("");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsOps.skillsErrAttachFailed"),
      );
    } finally {
      attachmentReads -= 1;
      setAttaching(attachmentReads > 0);
    }
  }
  function preparePendingSubmission() {
    if (pending) return pending;
    const content = skillContentInput.safeParse({
      ...currentDraft,
      key: props.entry ? currentDraft.key : defaultSkillKey(currentDraft.name),
    });
    if (!content.success) {
      setError(content.error.issues[0]?.message ?? t("settingsOps.skillsErrCheckSkill"));
      return undefined;
    }
    pending = {
      libraryId: initial.libraryId,
      revisionId: crypto.randomUUID(),
      expectedRevision,
      scope: currentScope,
      ...(props.projectId ? { projectId: props.projectId } : {}),
      content: content.data,
      draftVersion,
    };
    return pending;
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving || !reviewed()) return;
    const submission = preparePendingSubmission();
    if (!submission) return;
    const { draftVersion: submittedVersion, ...input } = submission;
    saving = true;
    setSaveState("saving");
    setError("");
    setSaveNotice("");
    try {
      const saved = await serverCall(saveSkill({ data: [input] }));
      expectedRevision = submission.expectedRevision + 1;
      pending = undefined;
      setSaveState("saved");
      if (draftVersion === submittedVersion && attachmentReads === 0)
        props.onSaved({ ...saved, scope: submission.scope });
      else setSaveNotice(t("settingsOps.skillsSaveNoticeLaterChanges"));
    } catch (cause) {
      // Confirmed validation/access denials did not write. Let the person correct
      // them; transport failures and unknown outcomes retain the exact request.
      if (cause instanceof APIRequestError && [400, 401, 403, 404, 422].includes(cause.status))
        pending = undefined;
      setSaveState("failed");
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsOps.skillsErrSaveFailed"),
      );
    } finally {
      saving = false;
    }
  }
  return (
    <form
      class="skill-editor grid max-w-[800px] gap-3"
      aria-label={t("settingsOps.skillsEditorAria")}
      onSubmit={(event) => void save(event)}
    >
      <h3 tabindex="-1">
        {props.entry ? t("settingsOps.skillsEditSkill") : t("settingsOps.skillsNewSkill")}
      </h3>
      <label>
        {t("settingsOps.fieldName")}
        <Input
          name="skill-name"
          required
          maxlength={100}
          value={draft().name}
          disabled={busy()}
          onValueChange={(name) => {
            const key = name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-|-$/g, "")
              .slice(0, 64);
            update({ name, ...(!props.entry && key.length > 1 ? { key } : {}) });
          }}
        />
      </label>
      <label>
        {t("settingsOps.fieldWhenToUse")}
        <Textarea
          required
          rows={2}
          maxlength={500}
          value={draft().description}
          disabled={busy()}
          onValueChange={(description) => update({ description })}
        />
      </label>
      <label>
        {t("settingsOps.skillsInstructionsTitle")}
        <Textarea
          required
          rows={9}
          maxlength={24000}
          value={draft().instructions}
          disabled={busy()}
          onValueChange={(instructions) => update({ instructions })}
        />
      </label>
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("settingsOps.skillsAvailableTo")}</span>
        <ChoiceSelect
          aria-label={t("settingsOps.skillsAvailableTo")}
          value={scope()}
          disabled={busy() || Boolean(props.entry) || Boolean(pending) || expectedRevision > 0}
          options={[
            { value: "personal", label: t("settingsOps.scopeOnlyMe") },
            ...(props.canManageProject && props.projectId
              ? [{ value: "project", label: t("settingsOps.scopeThisProject") }]
              : []),
            ...(props.canManageSystem
              ? [{ value: "system", label: t("settingsOps.skillsScopeEveryone") }]
              : []),
          ]}
          onChange={(value) => changeScope(value as SkillScope)}
        />
      </div>
      <p class="model-settings-note">{t("settingsOps.skillsSaveVersionNote")}</p>
      <section
        class="settings-section skill-editor-options"
        aria-label={t("settingsOps.skillsEditorOptionsAria")}
      >
        <h4>{t("settingsOps.skillsEditorOptionsTitle")}</h4>
        <label>
          {t("settingsOps.skillsInvocationName")}
          <Input value={draft().key} disabled={busy()} onValueChange={(key) => update({ key })} />
        </label>
        <div class="control-actions">
          <Show when={props.entry?.revisions[0]}>
            <button type="button" class="quiet-button" onClick={() => setCompareOpen(true)}>
              {t("settingsOps.skillsCompareWithSaved")}
            </button>
          </Show>
          <Show when={draft().sourceSkill}>
            <button type="button" class="quiet-button" onClick={() => setSourceOpen(true)}>
              {t("settingsOps.skillsOriginalSkillMd")}
            </button>
          </Show>
        </div>
        <fieldset class="skill-roles m-0 grid min-w-0 gap-3 rounded-sm border border-line-subtle p-3">
          <legend>{t("settingsOps.skillsAvailableIn")}</legend>
          <For each={["planning", "build"] as const}>
            {(role) => (
              <label class="model-checkbox flex! items-center gap-2">
                <Checkbox
                  checked={draft().roles.includes(role)}
                  disabled={busy()}
                  onCheckedChange={(checked) =>
                    update({
                      roles:
                        checked === true
                          ? [...draft().roles, role]
                          : draft().roles.filter((value) => value !== role),
                    })
                  }
                />
                {role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild")}
              </label>
            )}
          </For>
        </fieldset>
        <label class="model-checkbox flex! items-center gap-2">
          <Checkbox
            checked={draft().manualOnly ?? false}
            onCheckedChange={(checked) => update({ manualOnly: checked === true })}
          />
          {t("settingsOps.skillsManualOnlyCheckbox", { key: draft().key })}
        </label>
        <For each={draft().references} keyed={false}>
          {(file, index) => (
            <label>
              {file().path}
              <Textarea
                rows={4}
                value={file().body}
                onValueChange={(body) => {
                  update({
                    references: draft().references.map((value, current) =>
                      current === index ? { ...value, body } : value,
                    ),
                  });
                }}
              />
            </label>
          )}
        </For>
        <button
          type="button"
          class="quiet-button"
          disabled={busy() || draft().references.length >= 8}
          onClick={() =>
            update({
              references: [
                ...draft().references,
                { path: `references/note-${draft().references.length + 1}.md`, body: "" },
              ],
            })
          }
        >
          {t("settingsOps.skillsAddReference")}
        </button>
        <label>
          {t("settingsOps.skillsAttachFiles")}
          <input
            type="file"
            multiple
            disabled={busy()}
            onChange={(event) => void attach(event.currentTarget.files)}
          />
        </label>
        <p>{t("settingsOps.skillsPackageFilesCount", { count: draft().files?.length ?? 0 })}</p>
        <For each={draft().files}>
          {(file) => (
            <div class="skill-file my-3 flex flex-wrap items-start justify-between gap-3 [&_code]:min-w-0 [&_code]:[overflow-wrap:anywhere]">
              <code>{file.path}</code>
              <small>
                {file.encoding === "base64"
                  ? t("settingsOps.skillsFileKindBinary")
                  : file.executable
                    ? t("settingsOps.skillsFileKindExecutable")
                    : t("settingsOps.skillsFileKindText")}
              </small>
              <button
                type="button"
                class="quiet-button"
                disabled={busy()}
                onClick={() =>
                  update({ files: draft().files?.filter((value) => value.path !== file.path) })
                }
              >
                {t("settingsOps.skillsRemoveFile", { path: file.path })}
              </button>
            </div>
          )}
        </For>
        <Show when={draft().origin}>
          {(origin) => (
            <p class="model-settings-note">
              {tRich("settingsOps.skillsImportedFrom", {
                repository: (
                  <a href={origin().repository} target="_blank" rel="noopener noreferrer">
                    {origin().repository}
                  </a>
                ),
                commit: <code>{origin().commit}</code>,
                licence: origin().licence,
              })}
            </p>
          )}
        </Show>
        <Show when={draft().review}>
          <p class="model-settings-note">{draft().review?.adaptations}</p>
        </Show>
        <SettingsDialog
          open={compareOpen() && Boolean(props.entry?.revisions[0])}
          title={t("settingsOps.skillsCompareWithSaved")}
          wide
          onClose={() => setCompareOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setCompareOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <Show when={props.entry?.revisions[0]}>
            {(saved) => (
              <pre>
                {createPatch(
                  draft().key,
                  JSON.stringify(saved().content, null, 2),
                  JSON.stringify(draft(), null, 2),
                ).slice(0, 50000)}
              </pre>
            )}
          </Show>
        </SettingsDialog>
        <SettingsDialog
          open={sourceOpen() && Boolean(draft().sourceSkill)}
          title={t("settingsOps.skillsOriginalSkillMd")}
          wide
          onClose={() => setSourceOpen(false)}
          footer={
            <button type="button" class="primary-button" onClick={() => setSourceOpen(false)}>
              {t("common.done")}
            </button>
          }
        >
          <pre>{draft().sourceSkill}</pre>
        </SettingsDialog>
      </section>
      <Show when={props.warnings?.length}>
        <div class="skill-import-warnings rounded-l-none rounded-r-xs border-0 border-s-2 border-s-river bg-metadata px-3 py-2">
          <For each={props.warnings}>{(warning) => <p>{warning}</p>}</For>
          <label class="model-checkbox flex! items-center gap-2">
            <Checkbox
              checked={reviewed()}
              onCheckedChange={(checked) => setReviewed(checked === true)}
            />
            {t("settingsOps.skillsConfirmWarnings")}
          </label>
        </div>
      </Show>
      <p role="alert">{error()}</p>
      <Show when={attaching()}>
        <p role="status">{t("settingsOps.skillsReadingAttachments")}</p>
      </Show>
      <Show when={saveNotice()}>
        <p role="status">{saveNotice()}</p>
      </Show>
      <footer class="model-settings-actions flex-wrap">
        <button type="button" class="quiet-button" disabled={busy()} onClick={props.onCancel}>
          {t("settingsOps.backToLibrary")}
        </button>
        <Show when={props.onDiscard}>
          <button type="button" class="quiet-button" disabled={busy()} onClick={props.onDiscard}>
            {t("settingsOps.discardDraft")}
          </button>
        </Show>
        <button type="submit" class="primary-button" disabled={busy() || !reviewed()}>
          {busy() ? t("common.saving") : t("settingsOps.skillsSaveBtn")}
        </button>
      </footer>
    </form>
  );
}
