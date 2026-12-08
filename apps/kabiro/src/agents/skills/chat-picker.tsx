import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { SkillRole } from "#domain/conversation/skills";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import { type ServerValue, serverCall } from "../../platform/server-functions/result";
import { getSkillInvocations } from "../../platform/server-functions/skills";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../../app/ui/trigger-menu";

export function ChatSkillPicker(props: {
  projectID: string | undefined;
  workType: SkillRole;
  changeID?: string | undefined;
  scope: string;
  disabled?: boolean;
}) {
  const [adapter, setAdapter] = createSignal<ReturnType<typeof textFieldAdapter>>();
  const [view, setView] = createSignal<ServerValue<ReturnType<typeof getSkillInvocations>>>();
  const [error, setError] = createSignal("");
  const [query, setQuery] = createSignal("");
  let request: AbortController | undefined;
  let disposed = false;

  const contextKey = createMemo(() =>
    JSON.stringify([
      props.projectID,
      props.workType,
      props.changeID,
      props.scope,
      Boolean(props.disabled),
    ]),
  );

  createEffect(contextKey, () => {
    request?.abort();
    setView(undefined);
    setError("");
  });

  onCleanup(() => {
    disposed = true;
    request?.abort();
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
      const result = await serverCall(
        getSkillInvocations({ ...{ signal: current.signal }, data: [...args] }),
      );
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
    <span
      class="chat-skill-invoker contents"
      ref={(element) =>
        queueMicrotask(() => {
          if (disposed) return;
          const field = element.closest("form")?.querySelector("textarea");
          if (field) setAdapter(textFieldAdapter(field));
        })
      }
    >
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
