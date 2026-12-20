import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { SkillRole } from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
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
  textarea?: (() => HTMLTextAreaElement | undefined) | undefined;
  disabled?: boolean;
}) {
  const scopeKey = createMemo(
    () =>
      `${props.projectID ?? ""}:${props.workType}:${props.changeID ?? ""}:${props.scope}:${Boolean(props.disabled)}`,
  );
  const [fallbackField, setFallbackField] = createSignal<HTMLTextAreaElement | undefined>();
  const adapter = createMemo(() => {
    const field = props.textarea ? props.textarea() : fallbackField();
    return field ? textFieldAdapter(field) : undefined;
  });
  const [loaded, setLoaded] = createSignal<{
    scope: string;
    view: Awaited<ReturnType<typeof getSkillInvocations>> | undefined;
    error: string;
  }>({ scope: "", view: undefined, error: "" });
  const view = () => (loaded().scope === scopeKey() ? loaded().view : undefined);
  const error = () => (loaded().scope === scopeKey() ? loaded().error : "");
  const [query, setQuery] = createSignal("");
  let request: AbortController | undefined;
  let root: HTMLSpanElement | undefined;

  onSettled(() => {
    if (!props.textarea) {
      setFallbackField(root?.closest("form")?.querySelector("textarea") ?? undefined);
    }
    return () => request?.abort();
  });

  async function load() {
    const projectID = props.projectID;
    if (!projectID) return;
    const capturedScope = scopeKey();
    request?.abort();
    const current = new AbortController();
    request = current;
    setLoaded({ scope: capturedScope, view: undefined, error: "" });
    try {
      const result = await getSkillInvocations({
        signal: current.signal,
        data: {
          projectId: projectID,
          role: props.workType,
          ...(props.changeID ? { changeId: props.changeID } : {}),
        },
      });
      if (!current.signal.aborted && scopeKey() === capturedScope)
        setLoaded({ scope: capturedScope, view: result, error: "" });
    } catch (cause) {
      if (!current.signal.aborted && scopeKey() === capturedScope)
        setLoaded({
          scope: capturedScope,
          view: undefined,
          error:
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("settingsOps.skillsPickerLoadError"),
        });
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
                : [{ char: "/", type: "skill", insert: (item) => `/${item.value} ` }]
            }
            onQueryChange={setQuery}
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
