import { Portal } from "@solidjs/web";
import { bindLayer } from "@ui-sdk/core";
import { createEffect, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { getAttentionPeople } from "../../platform/server-functions/planning";
import { chooseMention, mentionEndingAt } from "../attachments/mention-text";
import { observeFloatingPosition } from "../editor/document-editor-popovers";
import type { AttentionPerson } from "./contracts";

function isMentionTarget(target: HTMLTextAreaElement, sharedTicket: boolean): boolean {
  if (target.disabled) return false;
  return Boolean(
    target.closest(".review-composer, .review-reply-composer") ||
      (sharedTicket && target.name === "message"),
  );
}

function handleMentionBackspace(event: KeyboardEvent): boolean {
  const field = event.target;
  if (
    event.key !== "Backspace" ||
    !(field instanceof HTMLTextAreaElement) ||
    field.selectionStart !== field.selectionEnd ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey
  )
    return false;
  // A chosen mention is one unit: remove it whole instead of leaving half a name.
  const length = mentionEndingAt(field.value, field.selectionStart);
  if (!length) return false;
  event.preventDefault();
  field.setRangeText("", field.selectionStart - length, field.selectionStart, "end");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

// Delegated input support keeps native textarea refs, attachment serialization,
// retained drafts, and each existing composer's submit behavior intact.
export function MentionSupport(props: {
  projectID: string | undefined;
  sharedTicket: boolean;
  loadPeople?: (id: string) => Promise<AttentionPerson[]>;
}) {
  const [options, setOptions] = createSignal<AttentionPerson[]>(() => {
    props.projectID;
    return [];
  });
  const [selected, setSelected] = createSignal(0);
  const [open, setOpen] = createSignal(() => {
    props.projectID;
    return false;
  });
  const [loading, setLoading] = createSignal(() => {
    props.projectID;
    return false;
  });
  const [error, setError] = createSignal("");
  const [position, setPosition] = createSignal({ left: 8, top: 8, width: 280 });
  let input: HTMLTextAreaElement | undefined;
  let start = 0,
    end = 0,
    generation = 0;
  let people: AttentionPerson[] = [];
  let loadedProjectID: string | undefined;
  let popup: HTMLElement | undefined;
  const listID = `mention-options-${createUniqueId()}`;
  function close() {
    if (!open() && !input) return;
    generation++;
    setOpen(false);
    setOptions([]);
    setLoading(false);
    input?.removeAttribute("aria-controls");
    input?.removeAttribute("aria-activedescendant");
    input?.removeAttribute("aria-autocomplete");
    input = undefined;
  }
  function positionPopup() {
    if (!open() && !input) return;
    if (!input?.isConnected) return close();
    const bounds = input.getBoundingClientRect();
    const width = Math.min(320, innerWidth - 16);
    const top =
      bounds.bottom + 240 > innerHeight ? Math.max(8, bounds.top - 240) : bounds.bottom + 4;
    setPosition({ left: Math.max(8, Math.min(bounds.left, innerWidth - width - 8)), top, width });
  }
  function choose(person: AttentionPerson) {
    const target = input;
    if (!target || target.disabled) return;
    target.setRangeText(`${chooseMention(person, target)} `, start, end, "end");
    close();
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.focus();
  }
  async function ensurePeopleLoaded(projectID: string, read: number): Promise<boolean> {
    if (loadedProjectID === projectID && people.length) return true;
    if (loadedProjectID !== projectID) {
      people = [];
      loadedProjectID = undefined;
    }
    setLoading(true);
    try {
      const result = await (props.loadPeople ?? ((id) => getAttentionPeople({ data: [id] })))(
        projectID,
      );
      if (read !== generation || props.projectID !== projectID) return false;
      people = result;
      loadedProjectID = projectID;
      return true;
    } catch {
      if (read === generation && props.projectID === projectID)
        setError(t("knowledge.inboxMembersLoadFailed"));
      return false;
    } finally {
      if (read === generation && props.projectID === projectID) setLoading(false);
    }
  }
  async function update(target: HTMLTextAreaElement) {
    const projectID = props.projectID;
    if (!projectID || !isMentionTarget(target, props.sharedTicket)) return close();
    const cursor = target.selectionStart;
    const token = /(?:^|\s)@([^\s@[\]]{0,40})$/.exec(target.value.slice(0, cursor));
    const query = token?.[1];
    if (query === undefined) return close();
    input = target;
    start = cursor - query.length - 1;
    end = cursor;
    const read = ++generation;
    setOpen(true);
    setSelected(0);
    setError("");
    positionPopup();
    target.setAttribute("aria-controls", listID);
    target.setAttribute("aria-autocomplete", "list");
    if (!(await ensurePeopleLoaded(projectID, read)) || read !== generation) return;
    // Solid applies the write later, so decide from the matches themselves, not options().
    const matches = people.filter((person) =>
      person.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    );
    setOptions(matches);
    if (matches.length) target.setAttribute("aria-activedescendant", `${listID}-0`);
    else target.removeAttribute("aria-activedescendant");
  }
  function handleOpenPickerKey(event: KeyboardEvent) {
    if (event.key === "Tab" && event.shiftKey) {
      close();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
      return;
    }
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options().length) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const next =
        (selected() + (event.key === "ArrowDown" ? 1 : -1) + options().length) % options().length;
      setSelected(next);
      input?.setAttribute("aria-activedescendant", `${listID}-${next}`);
      return;
    }
    if ((event.key === "Enter" || event.key === "Tab") && options()[selected()]) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const person = options()[selected()];
      if (person) choose(person);
    }
  }
  onSettled(() => {
    const onInput = (event: Event) => {
      if (event.target instanceof HTMLTextAreaElement) void update(event.target);
    };
    const onKey = (event: KeyboardEvent) => {
      if (handleMentionBackspace(event)) return;
      if (!open() || event.target !== input) return;
      handleOpenPickerKey(event);
    };
    document.addEventListener("input", onInput);
    document.addEventListener("keydown", onKey, true);
    return () => {
      close();
      document.removeEventListener("input", onInput);
      document.removeEventListener("keydown", onKey, true);
    };
  });
  createEffect(
    () => open(),
    (isOpen) => {
      if (!isOpen) return;
      const stopPositioning = observeFloatingPosition({
        targets: [],
        scrollTargets: [window],
        captureScroll: true,
        place: positionPopup,
      });
      let unbind: (() => void) | undefined;
      queueMicrotask(() => {
        if (!open() || !popup?.isConnected) return;
        unbind = bindLayer(popup, {
          contains: (target) => target === input,
          onDismiss: close,
        });
      });
      return () => {
        stopPositioning();
        unbind?.();
        generation++;
        input?.removeAttribute("aria-controls");
        input?.removeAttribute("aria-activedescendant");
        input?.removeAttribute("aria-autocomplete");
        input = undefined;
      };
    },
  );
  return (
    <Show when={open()}>
      <Portal>
        <section
          class="mention-picker glass-menu fixed z-[2000] max-h-[232px] overflow-auto text-ink"
          aria-label={t("common.projectMembers")}
          ref={popup}
          style={{
            left: `${position().left}px`,
            top: `${position().top}px`,
            width: `${position().width}px`,
          }}
        >
          <Show when={loading()}>
            <p class="m-0 px-2 py-1.5 text-ink-muted text-[0.75rem]" role="status">
              {t("knowledge.inboxLoadingMembers")}
            </p>
          </Show>
          <Show when={error()}>
            <p class="m-0 px-2 py-1.5 text-ink-muted text-[0.75rem]" role="alert">
              {error()}
            </p>
          </Show>
          <div role="listbox" aria-label={t("knowledge.inboxMentionMember")} id={listID}>
            <For each={options()}>
              {(person, index) => (
                <button
                  type="button"
                  role="option"
                  class="flex w-full flex-col items-start gap-1 border-0 rounded-menu-item p-2 bg-transparent shadow-none text-inherit text-start [font:inherit] text-[0.875rem] aria-selected:bg-accent hover:bg-chrome-hover"
                  aria-selected={selected() === index() ? "true" : "false"}
                  id={`${listID}-${index()}`}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => choose(person)}
                >
                  <span>{person.name}</span>
                  <small class="text-ink-muted text-[0.75rem]">
                    {person.develop
                      ? t("common.roleDeveloper")
                      : t("knowledge.inboxRoleContributor")}
                  </small>
                </button>
              )}
            </For>
          </div>
          <Show when={!loading() && !error() && !options().length}>
            <p class="m-0 px-2 py-1.5 text-ink-muted text-[0.75rem]">
              {t("knowledge.inboxNoMatchingMembers")}
            </p>
          </Show>
        </section>
      </Portal>
    </Show>
  );
}
