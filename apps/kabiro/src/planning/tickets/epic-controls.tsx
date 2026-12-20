import { createSignal, Show } from "solid-js";
import { epicFamilyIds } from "#domain/ticket";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Dialog, DialogBackdrop, DialogContent } from "../../app/ui/dialog";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { WindowHeading } from "../../app/ui/workspace-chrome";
import { plainErrorMessage } from "../../shared/command-error";
import type { Epic } from "../projects/contracts";

export type EpicEdit = { title: string; description: string; parentId: string | null };

export function EpicEditor(props: {
  current?: Epic | undefined;
  epics: readonly Epic[];
  pending: boolean;
  onClose(): void;
  onSave(input: EpicEdit): Promise<void>;
}) {
  const [error, setError] = createSignal("");
  const [parentId, setParentId] = createSignal(() => props.current?.parentId ?? "");
  const excluded = () =>
    props.current ? epicFamilyIds(props.epics, props.current.id) : new Set<string>();
  return (
    <Dialog open={true} onOpenChange={(next) => !next && props.onClose()}>
      <DialogBackdrop />
      <DialogContent
        class="ticket-create-dialog epic-editor max-h-[calc(100dvh-var(--space-8))] w-[min(30rem,calc(100vw-var(--space-8)))] max-w-[calc(100vw-var(--space-8))] overflow-auto border border-line-subtle p-0 text-ink"
        aria-labelledby="epic-editor-title"
        initialFocus='input[name="title"]'
      >
        <WindowHeading
          eyebrow={t("common.planning")}
          title={t(props.current ? "tickets.epicEditorEditTitle" : "tickets.epicEditorNewTitle")}
          titleID="epic-editor-title"
          onClose={props.onClose}
        />
        <form
          class="grid gap-4 px-5 py-4 max-[760px]:px-4"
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
            <Input
              name="title"
              defaultValue={props.current?.title ?? ""}
              maxlength={200}
              autofocus
              required
            />
          </label>
          <label class="grid gap-1">
            {t("common.description")}
            <Textarea
              name="description"
              defaultValue={props.current?.description ?? ""}
              maxlength={10000}
              rows={3}
            />
          </label>
          <div class="grid gap-1">
            <span class="text-sm font-medium">{t("tickets.epicParentLabel")}</span>
            <ChoiceSelect
              class="w-full"
              name="parentId"
              aria-label={t("tickets.epicParentLabel")}
              value={parentId()}
              options={[
                { value: "", label: t("tickets.epicNoParent") },
                ...props.epics
                  .filter((epic) => !excluded().has(epic.id))
                  .map((epic) => ({ value: epic.id, label: epic.title })),
              ]}
              onChange={setParentId}
            />
          </div>
          <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="quiet"
              size="md"
              disabled={props.pending}
              onClick={props.onClose}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" size="md" disabled={props.pending}>
              {t("tickets.epicSaveButton")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
