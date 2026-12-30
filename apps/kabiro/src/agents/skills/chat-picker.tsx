import { createMemo, createSignal, For, Show } from "solid-js";
import type { SkillRole } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../../app/ui/trigger-menu";
import { rpc } from "../../platform/rpc/client";

export type SlashQuickAction = {
  readonly id: string;
  readonly command: string;
  readonly label: string;
  readonly description: string;
  readonly run: () => void;
};

export function ChatSkillPicker(props: {
  projectID: string | undefined;
  workType: SkillRole;
  changeID?: string | undefined;
  scope: string;
  actions?: readonly SlashQuickAction[] | undefined;
  textarea?: (() => HTMLTextAreaElement | undefined) | undefined;
  disabled?: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const adapter = createMemo(() => {
    const field = props.textarea?.();
    return field ? textFieldAdapter(field) : undefined;
  });

  const skillsRead = createAsyncRead({
    dedupeKey: () =>
      `skill-invocations:${props.projectID}:${props.workType}:${props.changeID ?? ""}`,
    scope: createMemo(() =>
      open() && props.projectID && !props.disabled
        ? `${props.projectID}:${props.workType}:${props.changeID ?? ""}:${props.scope}`
        : undefined,
    ),
    fetch: (_key, signal) =>
      rpc.getSkillInvocations(
        {
          projectId: props.projectID as string,
          role: props.workType,
          ...(props.changeID ? { changeId: props.changeID } : {}),
        },
        signal,
      ),
    fallbackError: t("settingsOps.skillsPickerLoadError"),
  });

  const matchedActions = createMemo(() => {
    const q = query().toLocaleLowerCase();
    return (props.actions ?? []).filter((a) =>
      `${a.command} ${a.label} ${a.description}`.toLocaleLowerCase().includes(q),
    );
  });
  const matches = createMemo(() => {
    const q = query().toLocaleLowerCase();
    return (skillsRead.data()?.skills ?? []).filter((s) =>
      `${s.key} ${s.name}`.toLocaleLowerCase().includes(q),
    );
  });

  return (
    <span class="chat-skill-invoker contents">
      <Show when={adapter()}>
        {(editor) => (
          <TriggerMenu
            editor={editor()}
            triggers={
              props.disabled || (!props.projectID && !(props.actions?.length ?? 0))
                ? []
                : [
                    {
                      char: "/",
                      type: "skill",
                      insert: (item) => {
                        if (item.value.startsWith("action:")) {
                          const action = props.actions?.find(
                            (a) => a.id === item.value.slice("action:".length),
                          );
                          if (action) queueMicrotask(() => action.run());
                          return "";
                        }
                        return `/${item.value} `;
                      },
                    },
                  ]
            }
            onQueryChange={setQuery}
            onOpenChange={(visible) => {
              setOpen(visible);
              if (visible && props.projectID) void skillsRead.reload();
            }}
          >
            <TriggerMenuContent
              class="chat-skill-picker w-[min(21rem,calc(100vw-16px))] font-sans text-sm leading-[var(--leading-label)]"
              side="top"
              align="start"
              aria-label={t("settingsOps.skillsPickerAria")}
            >
              <Show when={skillsRead.error()}>
                <p class="m-0 p-2 text-xs text-ink-muted" aria-live="assertive">
                  {t("settingsOps.skillsPickerRetryHint", { error: skillsRead.error() })}
                </p>
              </Show>
              <Show when={props.projectID && !skillsRead.data() && !skillsRead.error()}>
                <p class="m-0 p-2 text-xs text-ink-muted" aria-live="polite">
                  {t("settingsOps.skillsPickerLoading")}
                </p>
              </Show>
              <Show when={matchedActions().length === 0 && skillsRead.data()}>
                {(current) => (
                  <TriggerMenuEmpty class="m-0 p-2">
                    {current().skills.length
                      ? t("settingsOps.skillsPickerNoMatches")
                      : current().conflicts.length
                        ? t("settingsOps.skillsPickerConflicts")
                        : t("settingsOps.skillsPickerEmpty")}
                  </TriggerMenuEmpty>
                )}
              </Show>
              <Show when={matchedActions().length > 0 || matches().length > 0}>
                <TriggerMenuList class="grid gap-0.5">
                  <Show when={matchedActions().length > 0}>
                    <div
                      role="presentation"
                      class="px-2 pt-1 pb-0.5 font-mono text-2xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint"
                    >
                      {t("desktop.slashActionsGroup")}
                    </div>
                    <For each={matchedActions()} keyed={(a) => a.id}>
                      {(action) => (
                        <TriggerMenuItem
                          value={`action:${action().id}`}
                          label={`/${action().command}`}
                          class="flex-col items-start gap-0.5 py-1.5 px-2"
                        >
                          <div class="flex w-full items-center justify-between gap-2">
                            <strong class="font-mono text-xs text-river-deep">
                              /{action().command}
                            </strong>
                            <span class="truncate text-xs font-medium text-ink">
                              {action().label}
                            </span>
                          </div>
                          <span class="max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-ink-muted text-xs">
                            {action().description}
                          </span>
                        </TriggerMenuItem>
                      )}
                    </For>
                  </Show>
                  <Show when={matches().length > 0}>
                    <Show when={matchedActions().length > 0}>
                      <div
                        role="presentation"
                        class="mt-1 border-t border-line-subtle px-2 pt-1.5 pb-0.5 font-mono text-2xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint"
                      >
                        {t("common.skills")}
                      </div>
                    </Show>
                    <For each={matches()} keyed={(skill) => skill.key}>
                      {(skill) => (
                        <TriggerMenuItem
                          value={skill().key}
                          label={skill().name}
                          class="flex-col items-start gap-0.5 py-1.5 px-2"
                        >
                          <strong class="max-w-full overflow-hidden text-ellipsis whitespace-nowrap">
                            {skill().name}
                          </strong>
                          <span class="max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-ink-muted text-xs">
                            {skill().description}
                          </span>
                        </TriggerMenuItem>
                      )}
                    </For>
                  </Show>
                </TriggerMenuList>
              </Show>
            </TriggerMenuContent>
          </TriggerMenu>
        )}
      </Show>
    </span>
  );
}
