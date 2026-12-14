import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { SkillRole } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../../app/ui/trigger-menu";
import { getSkillInvocations } from "../../platform/server-functions/agents";
import { plainErrorMessage } from "../../shared/command-error";

export function ChatSkillPicker(props: {
  projectID: string | undefined;
  workType: SkillRole;
  changeID?: string | undefined;
  scope: string;
  disabled?: boolean;
}) {
  const [adapter, setAdapter] = createSignal<ReturnType<typeof textFieldAdapter>>();
  const [view, setView] = createSignal<Awaited<ReturnType<typeof getSkillInvocations>>>();
  const [error, setError] = createSignal("");
  const [query, setQuery] = createSignal("");
  let request: AbortController | undefined;
  let root: HTMLSpanElement | undefined;

  createChangeEffect(
    () =>
      [
        props.projectID,
        props.workType,
        props.changeID,
        props.scope,
        Boolean(props.disabled),
      ] as const,
    () => {
      request?.abort();
      setView(undefined);
      setError("");
    },
    { defer: true },
  );

  onSettled(() => {
    const field = root?.closest("form")?.querySelector("textarea");
    if (field) setAdapter(textFieldAdapter(field));
    return () => {
      request?.abort();
    };
  });

  async function load() {
    const projectID = props.projectID;
    if (!projectID) return;
    request?.abort();
    const current = new AbortController();
    request = current;
    setError("");
    setView(undefined);
    try {
      const args: NonNullable<Parameters<typeof getSkillInvocations>[0]>["data"] = [
        projectID,
        props.workType,
      ];
      if (props.changeID) args.push(props.changeID);
      const result = await getSkillInvocations({ signal: current.signal, data: args });
      if (!current.signal.aborted) setView(result);
    } catch (cause) {
      if (!current.signal.aborted)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsOps.skillsPickerLoadError"),
        );
    }
  }

  const matches = createMemo(() =>
    (view()?.skills ?? []).filter((skill) =>
      `${skill.key} ${skill.name}`.toLocaleLowerCase().includes(query().toLocaleLowerCase()),
    ),
  );

  return (
    <span class="chat-skill-invoker contents" ref={root}>
      <Show when={adapter()}>
        {(editor) => (
          <TriggerMenu
            editor={editor()}
            triggers={
              props.disabled || !props.projectID
                ? []
                : [
                    {
                      char: "/",
                      type: "skill",
                      insert: (item) => `/${item.value} `,
                    },
                  ]
            }
            onQueryChange={(next) => setQuery(next)}
            onOpenChange={(visible) => {
              if (visible) void load();
              else request?.abort();
            }}
          >
            <TriggerMenuContent
              class="chat-skill-picker w-[min(20rem,calc(100vw-16px))] font-sans text-sm leading-[var(--leading-label)]"
              side="top"
              align="start"
              aria-label={t("settingsOps.skillsPickerAria")}
            >
              <Show when={error()}>
                <p class="m-0 p-2" aria-live="assertive">
                  {t("settingsOps.skillsPickerRetryHint", { error: error() })}
                </p>
              </Show>
              <Show when={!view() && !error()}>
                <p class="m-0 p-2" aria-live="polite">
                  {t("settingsOps.skillsPickerLoading")}
                </p>
              </Show>
              <Show when={view()}>
                {(current) => (
                  <>
                    <TriggerMenuEmpty class="m-0 p-2">
                      {current().skills.length
                        ? t("settingsOps.skillsPickerNoMatches")
                        : current().conflicts.length
                          ? t("settingsOps.skillsPickerConflicts")
                          : t("settingsOps.skillsPickerEmpty")}
                    </TriggerMenuEmpty>
                    <TriggerMenuList class="grid gap-0.5">
                      <For each={matches()} keyed={(skill) => skill.key}>
                        {(skill) => (
                          <TriggerMenuItem
                            value={skill().key}
                            label={skill().name}
                            class="flex-col items-start gap-0.5 min-h-11 py-1 px-2"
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
                    </TriggerMenuList>
                  </>
                )}
              </Show>
            </TriggerMenuContent>
          </TriggerMenu>
        )}
      </Show>
    </span>
  );
}
