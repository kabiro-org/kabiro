import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { SkillRole } from "#conversation-domain/skills";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { type ServerValue, serverCall } from "../server-functions/result";
import { getSkillInvocations } from "../server-functions/skills";
import { insertSkillInvocation, skillInvocationQuery } from "./chat-invocation";

export function ChatSkillPicker(props: {
  projectID: string | undefined;
  workType: SkillRole;
  changeID?: string | undefined;
  scope: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  const [view, setView] = createSignal<ServerValue<ReturnType<typeof getSkillInvocations>>>();
  const [error, setError] = createSignal("");
  const [position, setPosition] = createSignal<Record<string, string>>({});
  const [query, setQuery] = createSignal("");
  const [active, setActive] = createSignal(0);
  let textarea: HTMLTextAreaElement | undefined;
  let popup: HTMLDivElement | undefined;
  let request: AbortController | undefined;
  let disposed = false;
  let focusFrame = 0;
  const id = `chat-skills-${crypto.randomUUID()}`;
  const matches = () =>
    (view()?.skills ?? []).filter((skill) =>
      `${skill.key} ${skill.name}`.toLocaleLowerCase().includes(query().toLocaleLowerCase()),
    );
  const place = () => {
    const rectangle = textarea?.getBoundingClientRect();
    if (!rectangle) return;
    setPosition({
      left: `${Math.max(8, Math.min(rectangle.left, innerWidth - 328))}px`,
      bottom: `${Math.max(8, innerHeight - rectangle.top + 8)}px`,
      width: `${Math.min(320, innerWidth - 16)}px`,
      "max-height": `min(20rem, ${Math.max(44, rectangle.top - 16)}px)`,
    });
  };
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
    popup?.hidePopover();
    setView(undefined);
    setError("");
  });
  createEffect(open, (visible) => {
    if (!visible) return;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  });
  createEffect(
    () => [open(), active(), matches().map((skill) => skill.key)] as const,
    ([visible, index, keys]) => {
      if (!textarea) return;
      const key = keys[index];
      if (visible && key) textarea.setAttribute("aria-activedescendant", `${id}-${key}`);
      else textarea.removeAttribute("aria-activedescendant");
    },
  );
  const sync = () => {
    if (!textarea || textarea.disabled || props.disabled || !props.projectID) {
      popup?.hidePopover();
      return;
    }
    const next = skillInvocationQuery(
      textarea.value,
      textarea.selectionStart,
      textarea.selectionEnd,
    );
    if (next === null) {
      popup?.hidePopover();
      return;
    }
    if (next !== query()) {
      setQuery(next);
      setActive(0);
    }
    place();
    if (!popup?.matches(":popover-open")) {
      setView(undefined);
      setError("");
      popup?.showPopover();
    }
  };
  const keydown = (event: KeyboardEvent) => {
    if (!open() || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      popup?.hidePopover();
      return;
    }
    const options = matches();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!options.length) return;
      event.preventDefault();
      event.stopPropagation();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setActive((value) => (value + direction + options.length) % options.length);
      queueMicrotask(() =>
        popup?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }),
      );
    } else if (event.key === "Enter" || (event.key === "Tab" && !event.shiftKey)) {
      if (event.key === "Tab" && !options.length) {
        popup?.hidePopover();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const selected = options[active()];
      if (selected) choose(selected.key);
    }
  };
  const blur = () => {
    cancelAnimationFrame(focusFrame);
    focusFrame = requestAnimationFrame(() => {
      if (
        !disposed &&
        document.activeElement !== textarea &&
        !popup?.contains(document.activeElement)
      )
        popup?.hidePopover();
    });
  };
  onCleanup(() => {
    disposed = true;
    cancelAnimationFrame(focusFrame);
    request?.abort();
    textarea?.removeEventListener("input", sync);
    textarea?.removeEventListener("click", sync);
    textarea?.removeEventListener("select", sync);
    textarea?.removeEventListener("blur", blur);
    textarea?.removeEventListener("keydown", keydown, true);
    if (textarea?.getAttribute("aria-controls") === id) {
      for (const attribute of [
        "aria-controls",
        "aria-activedescendant",
        "aria-autocomplete",
        "aria-haspopup",
      ])
        textarea.removeAttribute(attribute);
    }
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
  function choose(key: string) {
    if (!textarea || textarea.disabled) return;
    const inserted = insertSkillInvocation(
      textarea.value,
      textarea.selectionStart,
      textarea.selectionEnd,
      key,
    );
    textarea.value = inserted.text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    popup?.hidePopover();
    textarea.focus();
    textarea.setSelectionRange(inserted.cursor, inserted.cursor);
  }
  return (
    <span
      class="chat-skill-invoker contents"
      ref={(element) =>
        queueMicrotask(() => {
          if (disposed) return;
          textarea = element.closest("form")?.querySelector("textarea") ?? undefined;
          if (!textarea) return;
          textarea.setAttribute("aria-controls", id);
          textarea.setAttribute("aria-autocomplete", "list");
          textarea.setAttribute("aria-haspopup", "listbox");
          textarea.addEventListener("input", sync);
          textarea.addEventListener("click", sync);
          textarea.addEventListener("select", sync);
          textarea.addEventListener("blur", blur);
          textarea.addEventListener("keydown", keydown, true);
        })
      }
    >
      <div
        ref={popup}
        id={id}
        class="chat-skill-picker glass-menu fixed inset-auto box-border m-0 overflow-y-auto font-sans text-sm leading-[var(--leading-label)] motion-reduce:animate-none"
        role="listbox"
        aria-label={t("settingsOps.skillsPickerAria")}
        popover="auto"
        style={position()}
        onToggle={(event) => {
          const visible = event.newState === "open";
          setOpen(visible);
          if (visible) {
            setActive(0);
            void load();
          } else request?.abort();
        }}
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
              <Show when={!matches().length}>
                <p class="m-0 p-2">
                  {current().skills.length
                    ? t("settingsOps.skillsPickerNoMatches")
                    : current().conflicts.length
                      ? t("settingsOps.skillsPickerConflicts")
                      : t("settingsOps.skillsPickerEmpty")}
                </p>
              </Show>
              <ul class="m-0 p-0 list-none" role="presentation">
                <For each={matches()}>
                  {(skill, index) => (
                    <li role="presentation">
                      <button
                        type="button"
                        role="option"
                        tabindex="-1"
                        id={`${id}-${skill.key}`}
                        class="flex flex-col gap-0.5 w-full min-h-11 py-1 px-2 border-0 rounded-menu-item text-inherit bg-transparent text-left font-[inherit] cursor-pointer aria-selected:bg-accent focus-visible:bg-accent focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:-outline-offset-2"
                        aria-selected={active() === index() ? "true" : "false"}
                        onPointerDown={(event) => event.preventDefault()}
                        onPointerMove={() => setActive(index())}
                        onClick={() => choose(skill.key)}
                      >
                        <strong class="max-w-full overflow-hidden text-ellipsis whitespace-nowrap">
                          {skill.name}
                        </strong>
                        <span class="max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-ink-muted text-xs">
                          {skill.description}
                        </span>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </>
          )}
        </Show>
      </div>
    </span>
  );
}
