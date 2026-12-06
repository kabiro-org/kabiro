import { createSignal, For, Show } from "solid-js";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";
import { Input, Textarea } from "../ui/input";
import { AgentOrb } from "./agent-orb";
import type { UnifiedAgentEntry } from "./agents-workspace-sidebar";

const STARTER_PRESETS = [
  {
    seed: "customer-support-agent",
    name: () => t("desktop.agentsStarterSupportName"),
    description: () => t("desktop.agentsStarterSupportDesc"),
    instructions: () => t("desktop.agentsStarterSupportInstructions"),
  },
  {
    seed: "document-reviewer-jade",
    name: () => t("desktop.agentsStarterDocsName"),
    description: () => t("desktop.agentsStarterDocsDesc"),
    instructions: () => t("desktop.agentsStarterDocsInstructions"),
  },
  {
    seed: "daily-briefing-iris",
    name: () => t("desktop.agentsStarterBriefingName"),
    description: () => t("desktop.agentsStarterBriefingDesc"),
    instructions: () => t("desktop.agentsStarterBriefingInstructions"),
  },
];

export function AgentsCatalogHome(props: {
  entries: readonly UnifiedAgentEntry[];
  loading: boolean;
  creating: boolean;
  onRefresh: () => void;
  onOpenCreate: () => void;
  onSelectAgent: (key: string) => void;
  onCreatePreset: (input: { name: string; description: string; instructions: string }) => void;
}) {
  return (
    <div class="min-h-0 flex-1 overflow-y-auto px-7 pt-6 pb-8">
      <div class="mx-auto w-full max-w-[52rem]">
        <Show when={props.entries.length > 0}>
          <header class="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-line-subtle pb-3">
            <div class="min-w-0">
              <h1 class="m-0 font-sans text-xl font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.agentsNavAgents")}
              </h1>
              <p class="m-0 mt-1 text-xs text-ink-muted">{t("desktop.agentsSpaceSubtitle")}</p>
            </div>
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                class="inline-grid size-8 cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-ink-muted hover:bg-code hover:text-ink disabled:opacity-50"
                title={t("desktop.agentsRefresh")}
                aria-label={t("desktop.agentsRefresh")}
                disabled={props.loading}
                onClick={props.onRefresh}
              >
                <Icon name="refresh" />
              </button>
              <Button
                type="button"
                class="primary-button h-8 px-3.5 text-xs"
                onClick={props.onOpenCreate}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsNewAgent")}</span>
              </Button>
            </div>
          </header>
        </Show>

        <Show
          when={props.entries.length > 0}
          fallback={
            <div class="mx-auto flex max-w-2xl flex-col items-center gap-6 py-10 text-center">
              <div class="grid gap-2">
                <h2 class="m-0 font-display text-3xl font-normal leading-tight text-ink">
                  {t("desktop.agentsEmptyTitle")}
                </h2>
                <p class="m-0 mx-auto max-w-xl text-sm leading-relaxed text-ink-muted">
                  {t("desktop.agentsEmptyDescription")}
                </p>
              </div>

              <Button
                type="button"
                class="primary-button h-10 px-5 text-sm"
                onClick={props.onOpenCreate}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsNewAgent")}</span>
              </Button>

              <div class="grid w-full divide-y divide-line-subtle border-y border-line-subtle text-left">
                <For each={STARTER_PRESETS}>
                  {(preset) => (
                    <button
                      type="button"
                      disabled={props.creating}
                      class="flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                      onClick={() =>
                        props.onCreatePreset({
                          name: preset.name(),
                          description: preset.description(),
                          instructions: preset.instructions(),
                        })
                      }
                    >
                      <div class="flex min-w-0 items-center gap-3">
                        <AgentOrb seed={preset.seed} size={28} />
                        <div class="grid min-w-0 gap-0.5">
                          <strong class="text-sm font-semibold text-ink">{preset.name()}</strong>
                          <span class="text-xs leading-relaxed text-ink-muted">
                            {preset.description()}
                          </span>
                        </div>
                      </div>
                      <span class="flex-none text-xs text-ink-faint">→</span>
                    </button>
                  )}
                </For>
              </div>
            </div>
          }
        >
          <div class="divide-y divide-line-subtle border-b border-line-subtle">
            <For each={props.entries}>
              {(entry) => (
                <button
                  type="button"
                  class="group flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                  onClick={() => props.onSelectAgent(entry.key)}
                >
                  <div class="flex min-w-0 flex-1 items-center gap-3">
                    <AgentOrb
                      seed={entry.slug}
                      size={32}
                      status={entry.published ? "published" : "draft"}
                    />
                    <div class="grid min-w-0 flex-1 gap-0.5">
                      <div class="flex flex-wrap items-center gap-2">
                        <h3 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                          {entry.name}
                        </h3>
                        <span class="text-xs text-ink-faint">
                          {entry.published
                            ? t("desktop.agentsStatusPublished")
                            : t("desktop.agentsStatusDraft")}
                        </span>
                        <Show when={entry.mastraRoot && entry.mastraRoot !== "src/mastra"}>
                          <span class="truncate font-mono text-[11px] text-ink-faint">
                            · {entry.mastraRoot}
                          </span>
                        </Show>
                      </div>
                      <p class="m-0 line-clamp-1 text-xs text-ink-muted">
                        {entry.description ||
                          entry.agent?.instructions.slice(0, 120) ||
                          entry.repoAgent?.instructionsPreview.slice(0, 120)}
                      </p>
                    </div>
                  </div>
                  <div class="flex flex-none items-center gap-2.5 text-xs text-ink-faint">
                    <Show when={entry.model}>
                      {(m) => <span class="font-mono text-[11px]">{m()}</span>}
                    </Show>
                    <Show when={entry.knowledgeCount > 0}>
                      <span>
                        ·{" "}
                        {formatPlural(entry.knowledgeCount, {
                          one: "desktop.agentsMetaDocsOne",
                          other: "desktop.agentsMetaDocsOther",
                        })}
                      </span>
                    </Show>
                    <Show when={entry.evalCount > 0}>
                      <span>
                        ·{" "}
                        {formatPlural(entry.evalCount, {
                          one: "desktop.agentsMetaTestsOne",
                          other: "desktop.agentsMetaTestsOther",
                        })}
                      </span>
                    </Show>
                    <span class="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink">
                      →
                    </span>
                  </div>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}

export function CreateAgentDialog(props: {
  open: boolean;
  creating: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: {
    name: string;
    description: string;
    instructions: string;
  }) => Promise<boolean>;
}) {
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [instructions, setInstructions] = createSignal("");

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const created = await props.onSubmit({
      name: name(),
      description: description(),
      instructions: instructions(),
    });
    if (created) {
      setName("");
      setDescription("");
      setInstructions("");
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop />
      <DialogContent class="max-w-lg">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{t("desktop.agentsCreateDialogTitle")}</DialogTitle>
          <DialogClose class="quiet-button size-7 p-0">
            <Icon name="close" />
          </DialogClose>
        </div>
        <form class="mt-4 grid gap-3" onSubmit={(e) => void handleSubmit(e)}>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-soft">
              {t("desktop.agentsCreateNameLabel")}
            </span>
            <Input
              required
              placeholder={t("desktop.agentsCreateNamePlaceholder")}
              value={name()}
              onValueChange={setName}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-soft">
              {t("desktop.agentsCreateDescriptionLabel")}
            </span>
            <Input
              placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
              value={description()}
              onValueChange={setDescription}
            />
          </label>
          <label class="grid gap-1">
            <span class="text-xs font-medium text-ink-soft">
              {t("desktop.agentsCreateInstructionsLabel")}
            </span>
            <Textarea
              rows={5}
              class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
              placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
              value={instructions()}
              onInput={(e) => setInstructions(e.currentTarget.value)}
            />
          </label>
          <div class="flex justify-end gap-2 pt-2">
            <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
            <Button
              type="submit"
              class="primary-button h-8 px-4 text-xs"
              disabled={props.creating || !name().trim()}
            >
              {props.creating ? t("desktop.agentsCreating") : t("desktop.agentsCreateSubmit")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
