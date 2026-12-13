import { createPatch } from "diff";
import { createSignal, For, Show, untrack } from "solid-js";
import {
  type SkillContent,
  type SkillLibraryEntry,
  type SkillScope,
  skillContentInput,
} from "#domain/skills-and-mcp";
import { t, tRich } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { saveSkill } from "../../platform/server-functions/agents";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { decodeUploadedFile } from "./library-state";

async function readSkillAttachmentFile(
  file: File,
): Promise<{ path: string; body: string; encoding: "utf8" | "base64" }> {
  if (file.size > 700_000) throw new Error(t("settingsOps.skillsErrAttachmentSize"));
  const { body, encoding } = await decodeUploadedFile(file);
  return { path: `assets/${file.name.replace(/[^A-Za-z0-9_.-]/g, "-")}`, body, encoding };
}

const slugifySkillKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);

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
    expectedRevision: props.entry?.current.revision ?? 0,
  }));
  const [draft, setDraft] = createSignal(initial.content);
  const [scope, setScope] = createSignal<SkillScope>(initial.scope);
  const [saving, setSaving] = createSignal(false);
  const [attaching, setAttaching] = createSignal(false);
  const [saveNotice, setSaveNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [reviewed, setReviewed] = createSignal(initial.reviewed);
  const [modal, setModal] = createSignal<"compare" | "source" | null>(null);
  let draftVersion = 0;
  let expectedRevision = initial.expectedRevision;
  let attachmentReads = 0;

  const update = (patch: Partial<SkillContent>) => {
    draftVersion += 1;
    setDraft((cur) => ({ ...cur, ...patch }));
  };

  async function attach(list: FileList | null) {
    if (!list?.length) return;
    attachmentReads += 1;
    setAttaching(true);
    try {
      const files: NonNullable<SkillContent["files"]> = [];
      for (const file of list) {
        const encoded = await readSkillAttachmentFile(file);
        if (files.some((v) => v.path === encoded.path))
          throw new Error(t("settingsOps.skillsErrAttachmentDuplicate", { name: file.name }));
        files.push(encoded);
      }
      const existing = draft().files ?? [];
      for (const file of files) {
        if (existing.some((v) => v.path === file.path))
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

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving() || !reviewed()) return;
    const current = draft();
    const parsed = skillContentInput.safeParse({
      ...current,
      key: props.entry ? current.key : slugifySkillKey(current.name) || "custom-skill",
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t("settingsOps.skillsErrCheckSkill"));
      return;
    }
    const submittedVersion = draftVersion;
    const targetScope = scope();
    setSaving(true);
    setError("");
    setSaveNotice("");
    try {
      const saved = await serverCall(
        saveSkill({
          data: [
            {
              libraryId: initial.libraryId,
              revisionId: crypto.randomUUID(),
              expectedRevision,
              scope: targetScope,
              ...(props.projectId ? { projectId: props.projectId } : {}),
              content: parsed.data,
            },
          ],
        }),
      );
      expectedRevision += 1;
      if (draftVersion === submittedVersion && attachmentReads === 0)
        props.onSaved({ ...saved, scope: targetScope });
      else setSaveNotice(t("settingsOps.skillsSaveNoticeLaterChanges"));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("settingsOps.skillsErrSaveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      class="skill-editor grid max-w-[800px] gap-3"
      aria-label={t("settingsOps.skillsEditorAria")}
      onSubmit={(event) => void save(event)}
    >
      <h3 tabindex="-1">
        {t(props.entry ? "settingsOps.skillsEditSkill" : "settingsOps.skillsNewSkill")}
      </h3>
      <label>
        {t("common.name")}
        <Input
          name="skill-name"
          required
          maxlength={100}
          value={draft().name}
          disabled={saving()}
          onValueChange={(name) => {
            const key = slugifySkillKey(name);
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
          disabled={saving()}
          onValueChange={(description) => update({ description })}
        />
      </label>
      <label>
        {t("common.instructions")}
        <Textarea
          required
          rows={9}
          maxlength={24000}
          value={draft().instructions}
          disabled={saving()}
          onValueChange={(instructions) => update({ instructions })}
        />
      </label>
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("common.availableTo")}</span>
        <ChoiceSelect
          aria-label={t("common.availableTo")}
          value={scope()}
          disabled={saving() || Boolean(props.entry) || expectedRevision > 0}
          options={[
            { value: "personal", label: t("settingsOps.scopeOnlyMe") },
            ...(props.canManageProject && props.projectId
              ? [{ value: "project", label: t("settingsOps.scopeThisProject") }]
              : []),
            ...(props.canManageSystem
              ? [{ value: "system", label: t("settingsOps.skillsScopeEveryone") }]
              : []),
          ]}
          onChange={(value) => {
            if (expectedRevision > 0 || props.entry) return;
            draftVersion += 1;
            setScope(value as SkillScope);
          }}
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
          <Input value={draft().key} disabled={saving()} onValueChange={(key) => update({ key })} />
        </label>
        <div class="control-actions">
          <Show when={props.entry?.current}>
            <button type="button" class="quiet-button" onClick={() => setModal("compare")}>
              {t("settingsOps.skillsCompareWithSaved")}
            </button>
          </Show>
          <Show when={draft().sourceSkill}>
            <button type="button" class="quiet-button" onClick={() => setModal("source")}>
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
                  disabled={saving()}
                  onCheckedChange={(checked) =>
                    update({
                      roles:
                        checked === true
                          ? [...draft().roles, role]
                          : draft().roles.filter((v) => v !== role),
                    })
                  }
                />
                {t(role === "planning" ? "common.planning" : "common.build")}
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
                onValueChange={(body) =>
                  update({
                    references: draft().references.map((v, cur) =>
                      cur === index ? { ...v, body } : v,
                    ),
                  })
                }
              />
            </label>
          )}
        </For>
        <button
          type="button"
          class="quiet-button"
          disabled={saving() || draft().references.length >= 8}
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
            disabled={saving()}
            onChange={(event) => void attach(event.currentTarget.files)}
          />
        </label>
        <p>{t("settingsOps.skillsPackageFilesCount", { count: draft().files?.length ?? 0 })}</p>
        <For each={draft().files}>
          {(file) => (
            <div class="skill-file my-3 flex flex-wrap items-start justify-between gap-3 [&_code]:min-w-0 [&_code]:[overflow-wrap:anywhere]">
              <code>{file.path}</code>
              <small>
                {t(
                  file.encoding === "base64"
                    ? "settingsOps.skillsFileKindBinary"
                    : file.executable
                      ? "settingsOps.skillsFileKindExecutable"
                      : "settingsOps.skillsFileKindText",
                )}
              </small>
              <button
                type="button"
                class="quiet-button"
                disabled={saving()}
                onClick={() =>
                  update({ files: draft().files?.filter((v) => v.path !== file.path) })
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
          open={
            (modal() === "compare" && Boolean(props.entry?.current)) ||
            (modal() === "source" && Boolean(draft().sourceSkill))
          }
          title={t(
            modal() === "compare"
              ? "settingsOps.skillsCompareWithSaved"
              : "settingsOps.skillsOriginalSkillMd",
          )}
          wide
          onClose={() => setModal(null)}
          footer={
            <button type="button" class="primary-button" onClick={() => setModal(null)}>
              {t("common.done")}
            </button>
          }
        >
          <pre>
            {modal() === "compare" && props.entry?.current
              ? createPatch(
                  draft().key,
                  JSON.stringify(props.entry.current.content, null, 2),
                  JSON.stringify(draft(), null, 2),
                ).slice(0, 50_000)
              : draft().sourceSkill}
          </pre>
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
        <button type="button" class="quiet-button" disabled={saving()} onClick={props.onCancel}>
          {t("settingsOps.backToLibrary")}
        </button>
        <Show when={props.onDiscard}>
          <button type="button" class="quiet-button" disabled={saving()} onClick={props.onDiscard}>
            {t("settingsOps.discardDraft")}
          </button>
        </Show>
        <button type="submit" class="primary-button" disabled={saving() || !reviewed()}>
          {t(saving() ? "common.saving" : "settingsOps.skillsSaveBtn")}
        </button>
      </footer>
    </form>
  );
}
