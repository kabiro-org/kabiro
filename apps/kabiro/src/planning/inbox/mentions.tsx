import { type JSX, Portal } from "@solidjs/web";
import { bindLayer } from "@ui-sdk/core";
import { createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { type MentionBinder, MentionContext } from "../../app/ui/client";
import { getAttentionPeople } from "../../platform/server-functions/planning";
import { chooseMention, mentionEndingAt } from "../attachments/mention-text";
import type { AttentionPerson } from "./contracts";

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
  const length = mentionEndingAt(field.value, field.selectionStart);
  if (!length) return false;
  event.preventDefault();
  field.setRangeText("", field.selectionStart - length, field.selectionStart, "end");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

export function MentionSupport(props: {
  projectID: string | undefined;
  sharedTicket: boolean;
  loadPeople?: (id: string) => Promise<AttentionPerson[]>;
  children?: JSX.Element;
}) {
  const reset = <T,>(initial: T) =>
    createSignal<T>(() => {
      props.projectID;
      return initial;
    });
  const [options, setOptions] = reset<AttentionPerson[]>([]);
  const [open, setOpen] = reset(false);
  const [loading, setLoading] = reset(false);
  const [selected, setSelected] = createSignal(0);
  const [error, setError] = createSignal("");
  const [position, setPosition] = createSignal({ left: 8, top: 8, width: 280 });
  let input: HTMLTextAreaElement | undefined;
  let popup: HTMLElement | undefined;
  let detachLayer: (() => void) | undefined;
  let loadedProjectID: string | undefined;
  let people: AttentionPerson[] = [];
  let [start, end, generation] = [0, 0, 0];
  const listID = `mention-options-${createUniqueId()}`;

  function close() {
    detachLayer?.();
    detachLayer = undefined;
    if (!open() && !input) return;
    generation++;
    setOpen(false);
    setOptions([]);
    setLoading(false);
    for (const attr of ["aria-controls", "aria-activedescendant", "aria-autocomplete"])
      input?.removeAttribute(attr);
    input = undefined;
  }

  function positionPopup() {
    if (!open() && !input) return;
    if (!input?.isConnected) return close();
    const b = input.getBoundingClientRect();
    const width = Math.min(320, innerWidth - 16);
    setPosition({
      left: Math.max(8, Math.min(b.left, innerWidth - width - 8)),
      top: b.bottom + 240 > innerHeight ? Math.max(8, b.top - 240) : b.bottom + 4,
      width,
    });
  }

  function attachLayer() {
    if (detachLayer) return;
    const ac = new AbortController();
    window.addEventListener("resize", positionPopup, { signal: ac.signal });
    window.addEventListener("scroll", positionPopup, { capture: true, signal: ac.signal });
    let unbind: (() => void) | undefined;
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed && open() && popup?.isConnected)
        unbind = bindLayer(popup, { contains: (target) => target === input, onDismiss: close });
    });
    detachLayer = () => {
      disposed = true;
      ac.abort();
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

  async function update(target: HTMLTextAreaElement, sharedTicketOnly?: boolean) {
    const projectID = props.projectID;
    const eligible = !target.disabled && (!sharedTicketOnly || props.sharedTicket);
    if (!projectID || !eligible) return close();
    const cursor = target.selectionStart;
    const query = /(?:^|\s)@([^\s@[\]]{0,40})$/.exec(target.value.slice(0, cursor))?.[1];
    if (query === undefined) return close();
    input = target;
    start = cursor - query.length - 1;
    end = cursor;
    const read = ++generation;
    setOpen(true);
    attachLayer();
    setSelected(0);
    setError("");
    positionPopup();
    target.setAttribute("aria-controls", listID);
    target.setAttribute("aria-autocomplete", "list");
    if (!(await ensurePeopleLoaded(projectID, read)) || read !== generation) return;
    const matches = people.filter((p) =>
      p.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    );
    setOptions(matches);
    if (matches.length) target.setAttribute("aria-activedescendant", `${listID}-0`);
    else target.removeAttribute("aria-activedescendant");
  }

  function handleOpenPickerKey(e: KeyboardEvent) {
    if (e.key === "Tab" && e.shiftKey) return close();
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      return close();
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && options().length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      const next =
        (selected() + (e.key === "ArrowDown" ? 1 : -1) + options().length) % options().length;
      setSelected(next);
      input?.setAttribute("aria-activedescendant", `${listID}-${next}`);
      return;
    }
    const person = e.key === "Enter" || e.key === "Tab" ? options()[selected()] : undefined;
    if (person) {
      e.preventDefault();
      e.stopImmediatePropagation();
      choose(person);
    }
  }

  const bindTextarea: MentionBinder = (target, options) => {
    const onInput = () => void update(target, options?.sharedTicketOnly);
    const onKey = (e: KeyboardEvent) => {
      if (!handleMentionBackspace(e) && open() && target === input) handleOpenPickerKey(e);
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
                      {person().develop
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
    </MentionContext>
  );
}
