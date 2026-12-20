import { type JSX, Portal } from "@solidjs/web";
import { bindLayer } from "@ui-sdk/core";
import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { type MentionBinder, MentionContext } from "../../app/ui/client";
import { getAttentionPeople } from "../../platform/server-functions/planning";
import { chooseMention, mentionEndingAt } from "../attachments/mention-text";
import { editorPopoverPosition } from "../editor/document-model";
import { scopedSignal } from "../local-draft";
import type { AttentionPerson } from "./contracts";

export function MentionSupport(props: {
  projectID: string | undefined;
  sharedTicket: boolean;
  loadPeople?: (id: string) => Promise<AttentionPerson[]>;
  children?: JSX.Element;
}) {
  const projectScope = () => props.projectID;
  const [open, setOpen] = scopedSignal(projectScope, () => false);
  const [query, setQuery] = scopedSignal(projectScope, () => "");
  const [selected, setSelected] = createSignal(0);
  const [position, setPosition] = createSignal({ left: 8, top: 8, width: 280 });
  let input: HTMLTextAreaElement | undefined;
  let popup: HTMLElement | undefined;
  let detachLayer: (() => void) | undefined;
  let [start, end] = [0, 0];
  const listID = `mention-options-${createUniqueId()}`;

  const peopleQuery = createLiveQuery<AttentionPerson[], string>({
    scope: () => (open() ? props.projectID : undefined),
    readSource: () => null,
    fetch: (id, signal) =>
      props.loadPeople
        ? props.loadPeople(id)
        : getAttentionPeople({ ...(signal ? { signal } : {}), data: id }),
    fallbackError: t("knowledge.inboxMembersLoadFailed"),
  });

  const options = createMemo(() => {
    const q = query().toLocaleLowerCase();
    return (peopleQuery.data() ?? []).filter((p) => p.name.toLocaleLowerCase().includes(q));
  });

  function close() {
    detachLayer?.();
    detachLayer = undefined;
    if (!open() && !input) return;
    setOpen(false);
    setQuery("");
    for (const attr of ["aria-controls", "aria-activedescendant", "aria-autocomplete"])
      input?.removeAttribute(attr);
    input = undefined;
  }

  function positionPopup() {
    if (!open() && !input) return;
    if (!input?.isConnected) return close();
    const width = Math.min(320, innerWidth - 16);
    const { left, top } = editorPopoverPosition({
      anchor: input.getBoundingClientRect(),
      bounds: { left: 8, top: 8, right: innerWidth - 8, bottom: innerHeight - 8 },
      width,
      height: popup?.getBoundingClientRect().height || 232,
      gap: 4,
      preferBelow: true,
      align: "start",
    });
    setPosition({ left, top, width });
  }

  function attachLayer() {
    if (detachLayer) return;
    let unbind: (() => void) | undefined;
    const onMove = () => positionPopup();
    window.addEventListener("resize", onMove, { passive: true });
    window.addEventListener("scroll", onMove, { capture: true, passive: true });
    queueMicrotask(() => {
      if (open() && popup?.isConnected) {
        unbind = bindLayer(popup, { contains: (target) => target === input, onDismiss: close });
        positionPopup();
      }
    });
    detachLayer = () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
      unbind?.();
    };
  }

  function choose(person: AttentionPerson) {
    const target = input;
    if (!target || target.disabled) return;
    target.setRangeText(`${chooseMention(person, target)} `, start, end, "end");
    close();
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.focus();
  }

  function update(target: HTMLTextAreaElement, sharedTicketOnly?: boolean) {
    if (!props.projectID || target.disabled || (sharedTicketOnly && !props.sharedTicket))
      return close();
    const cursor = target.selectionStart;
    const matched = /(?:^|\s)@([^\s@[\]]{0,40})$/.exec(target.value.slice(0, cursor))?.[1];
    if (matched === undefined) return close();
    input = target;
    [start, end] = [cursor - matched.length - 1, cursor];
    setQuery(matched);
    setSelected(0);
    setOpen(true);
    attachLayer();
    positionPopup();
    target.setAttribute("aria-controls", listID);
    target.setAttribute("aria-autocomplete", "list");
    if (options().length) target.setAttribute("aria-activedescendant", `${listID}-0`);
    else target.removeAttribute("aria-activedescendant");
  }

  function handleOpenPickerKey(e: KeyboardEvent) {
    if (e.key === "Tab" && e.shiftKey) return close();
    const stop = () => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    if (e.key === "Escape") {
      stop();
      return close();
    }
    const list = options();
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && list.length) {
      stop();
      const next = (selected() + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
      setSelected(next);
      input?.setAttribute("aria-activedescendant", `${listID}-${next}`);
      return;
    }
    const person = e.key === "Enter" || e.key === "Tab" ? list[selected()] : undefined;
    if (person) {
      stop();
      choose(person);
    }
  }

  const bindTextarea: MentionBinder = (target, opts) => {
    const onInput = () => update(target, opts?.sharedTicketOnly);
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === "Backspace" &&
        target.selectionStart === target.selectionEnd &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        const len = mentionEndingAt(target.value, target.selectionStart);
        if (len) {
          e.preventDefault();
          target.setRangeText("", target.selectionStart - len, target.selectionStart, "end");
          target.dispatchEvent(new Event("input", { bubbles: true }));
          return;
        }
      }
      if (open() && target === input) handleOpenPickerKey(e);
    };
    target.addEventListener("input", onInput);
    target.addEventListener("keydown", onKey, true);
    return () => {
      if (input === target) close();
      target.removeEventListener("input", onInput);
      target.removeEventListener("keydown", onKey, true);
    };
  };

  onCleanup(close);

  return (
    <MentionContext value={bindTextarea}>
      {props.children}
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
            <Show when={peopleQuery.loading()}>
              <p class="m-0 px-2 py-1.5 text-ink-muted text-[0.75rem]" role="status">
                {t("knowledge.inboxLoadingMembers")}
              </p>
            </Show>
            <Show when={peopleQuery.error()}>
              <p class="m-0 px-2 py-1.5 text-ink-muted text-[0.75rem]" role="alert">
                {peopleQuery.error()}
              </p>
            </Show>
            <div role="listbox" aria-label={t("knowledge.inboxMentionMember")} id={listID}>
              <For each={options()} keyed={(p) => p.id}>
                {(person, index) => (
                  <button
                    type="button"
                    role="option"
                    class="flex w-full flex-col items-start gap-1 border-0 rounded-menu-item p-2 bg-transparent shadow-none text-inherit text-start [font:inherit] text-[0.875rem] aria-selected:bg-accent hover:bg-chrome-hover"
                    aria-selected={selected() === index() ? "true" : "false"}
                    id={`${listID}-${index()}`}
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={() => choose(person())}
                  >
                    <span>{person().name}</span>
                    <small class="text-ink-muted text-[0.75rem]">
                      {t(
                        person().develop
                          ? "common.roleDeveloper"
                          : "knowledge.inboxRoleContributor",
                      )}
                    </small>
                  </button>
                )}
              </For>
            </div>
            <Show when={!peopleQuery.loading() && !peopleQuery.error() && !options().length}>
              <p class="m-0 px-2 py-1.5 text-ink-muted text-[0.75rem]">
                {t("knowledge.inboxNoMatchingMembers")}
              </p>
            </Show>
          </section>
        </Portal>
      </Show>
    </MentionContext>
  );
}
