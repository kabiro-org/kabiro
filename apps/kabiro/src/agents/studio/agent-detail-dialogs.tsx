import { Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import { ChoiceSelect } from "../../app/ui/select";

export function AgentIntegrateDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  integrateMode: "auto" | "folder";
  onModeChange: (mode: "auto" | "folder") => void;
  integrateFolder: string;
  onFolderChange: (folder: string) => void;
  repoTargetFolders: readonly string[];
  onSubmit: () => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop />
      <DialogContent class="max-w-md">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{t("desktop.agentsIntegrateTitle")}</DialogTitle>
          <DialogClose class="quiet-button size-7 p-0">
            <Icon name="close" />
          </DialogClose>
        </div>
        <p class="m-0 mt-2 text-xs leading-relaxed text-ink-muted">
          {t("desktop.agentsIntegrateBody")}
        </p>
        <div class="mt-4 grid gap-2.5">
          <button
            type="button"
            class={`grid cursor-pointer gap-0.5 rounded-lg border p-3 text-left transition-colors ${
              props.integrateMode === "auto"
                ? "border-line-accent bg-accent/50"
                : "border-line-subtle bg-card hover:border-line-accent"
            }`}
            onClick={() => props.onModeChange("auto")}
          >
            <span class="text-xs font-semibold text-ink">
              {t("desktop.agentsIntegrateAutoLabel")}
            </span>
            <span class="text-xs text-ink-muted">{t("desktop.agentsIntegrateAutoDesc")}</span>
          </button>
          <div
            class={`grid gap-2 rounded-lg border p-3 transition-colors ${
              props.integrateMode === "folder"
                ? "border-line-accent bg-accent/50"
                : "border-line-subtle bg-card"
            }`}
          >
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink"
              onClick={() => props.onModeChange("folder")}
            >
              {t("desktop.agentsIntegrateFolderLabel")}
            </button>
            <Show when={props.integrateMode === "folder"}>
              <ChoiceSelect
                aria-label={t("desktop.agentsIntegrateFolderLabel")}
                class="w-full font-mono text-xs"
                value={props.integrateFolder}
                options={[
                  { value: "", label: t("desktop.agentsIntegrateFolderRoot") },
                  ...props.repoTargetFolders.map((folder) => ({ value: folder, label: folder })),
                ]}
                onChange={props.onFolderChange}
              />
            </Show>
          </div>
        </div>
        <div class="mt-5 flex justify-end gap-2">
          <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
          <Button variant="primary" size="sm" onClick={props.onSubmit}>
            <Icon name="agent" />
            <span>{t("desktop.agentsIntegrateSubmit")}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
