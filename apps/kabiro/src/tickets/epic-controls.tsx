import { createEffect, createSignal, For, Show } from "solid-js";
import { epicFamilyIds } from "#ticket-domain/epic";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import type { Epic } from "../projects/contracts";
import { WindowHeading } from "../workspace-chrome";

export type EpicEdit = { title: string; description: string; parentId: string | null };

export function EpicEditor(props: {
  current?: Epic | undefined;
  epics: readonly Epic[];
  pending: boolean;
  onClose(): void;
  onSave(input: EpicEdit): Promise<void>;
}) {
  let dialog: HTMLDialogElement | undefined;
  const [error, setError] = createSignal("");
  const excluded = () =>
    props.current ? epicFamilyIds(props.epics, props.current.id) : new Set<string>();
  createEffect(
    () => true,
    () => {
      dialog?.showModal();
      return () => dialog?.close();
    },
  );
  return (
    <dialog
      class="ticket-create-dialog epic-editor max-h-[calc(100dvh-var(--space-8))] max-w-[calc(100vw-var(--space-8))] overflow-auto border border-line-subtle p-4 text-ink backdrop:bg-[var(--material-backdrop)] backdrop:[backdrop-filter:var(--backdrop-backdrop)]"
      ref={dialog}
      aria-labelledby="epic-editor-title"
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      <WindowHeading
        eyebrow={t("tickets.epicEditorEyebrow")}
        title={props.current ? t("tickets.epicEditorEditTitle") : t("tickets.epicEditorNewTitle")}
        titleID="epic-editor-title"
        onClose={props.onClose}
      />
      <form
        class="project-form"
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          setError("");
          void props
            .onSave({
              title: String(data.get("title") ?? ""),
              description: String(data.get("description") ?? ""),
              parentId: String(data.get("parentId") ?? "") || null,
            })
            .catch((cause: unknown) =>
              setError(
                cause instanceof Error
                  ? plainErrorMessage(cause.message)
                  : t("tickets.epicSaveError"),
              ),
            );
        }}
      >
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
        <label class="grid gap-1">
          {t("tickets.epicTitleLabel")}
          <input
            name="title"
            value={props.current?.title ?? ""}
            maxlength="200"
            autofocus
            required
          />
        </label>
        <label class="grid gap-1">
          {t("tickets.descriptionLabel")}
          <textarea
            name="description"
            value={props.current?.description ?? ""}
            maxlength="10000"
            rows="3"
          />
        </label>
        <label class="grid gap-1">
          {t("tickets.epicParentLabel")}
          <select class="w-full" name="parentId" value={props.current?.parentId ?? ""}>
            <option value="">{t("tickets.epicNoParent")}</option>
            <For each={props.epics.filter((epic) => !excluded().has(epic.id))}>
              {(epic) => <option value={epic.id}>{epic.title}</option>}
            </For>
          </select>
        </label>
        <button type="submit" class="primary-button" disabled={props.pending}>
          {t("tickets.epicSaveButton")}
        </button>
      </form>
    </dialog>
  );
}
