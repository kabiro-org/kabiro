import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import { plainFailureMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import type { Epic } from "../projects/contracts";
import { forgejoSsoURL } from "../../shared/source-review";
import { Input } from "../../app/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { localizeTicketActionLabel, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import type { TicketDependencyPickerProps } from "./ticket-workspace-types";

type ActionView = "actions" | "epic" | "dependency" | "diagnostics" | "request";

const menuItemClass =
  "flex w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent bg-none px-3 py-1.5 text-left font-[inherit] no-underline shadow-none backdrop-blur-none hover:bg-accent hover:translate-none [&>span]:min-w-0 [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere] [&>span+svg]:-rotate-90 [&>span+svg]:text-ink-muted";

function SecondaryMenuButton(props: {
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  class?: string;
  disabled?: boolean;
  expanded?: boolean;
  chevron?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      class={`${props.class ?? "quiet-button"} ${menuItemClass}`}
      aria-expanded={props.expanded === undefined ? undefined : props.expanded ? "true" : "false"}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
      <span>{props.label}</span>
      <Show when={props.chevron}>
        <Icon name="chevron" />
      </Show>
    </button>
  );
}

function actionViewLabel(view: ActionView | undefined): string {
  if (view === "actions") return t("tickets.ticketActions");
  if (view === "epic") return t("tickets.assignToEpic");
  if (view === "dependency") return t("tickets.addDependency");
  if (view === "request") return t("tickets.requestDetails");
  return t("tickets.diagnostics");
}

function TicketSecondaryPicker(props: {
  view: "epic" | "dependency";
  query: string;
  onQuery(value: string): void;
  epics: readonly Epic[];
  epicID: string | null | undefined;
  pending: boolean;
  trashed: boolean;
  onAssignEpic(id: string | null): void;
  dependencies: readonly { id: string; title: string }[];
  dependenciesAdmitted: boolean;
  onAddDependency(id: string): Promise<boolean>;
  onFinish(): void;
}) {
  return (
    <>
      <div class="ticket-picker-search mx-1 mb-1 flex min-w-0 items-center gap-2 rounded-menu-item border border-line-subtle px-2 py-1 text-ink-muted focus-within:border-focus">
        <Icon name="search" />
        <Input
          type="search"
          class="min-h-0 min-w-0 rounded-none border-0 bg-transparent px-0 py-1 [font:inherit] shadow-none outline-none"
          aria-label={
            props.view === "epic" ? t("tickets.searchEpicsAria") : t("tickets.searchTicketsAria")
          }
          placeholder={
            props.view === "epic"
              ? t("tickets.searchEpicsPlaceholder")
              : t("tickets.searchTicketsPlaceholder")
          }
          value={props.query}
          onValueChange={props.onQuery}
        />
      </div>
      <div class="ticket-picker-options max-h-[min(18rem,40vh)] overflow-y-auto overscroll-contain">
        <Show when={props.view === "epic"}>
          <Show when={!props.query.trim()}>
            <button
              type="button"
              class={`quiet-button ${menuItemClass} aria-pressed:bg-accent aria-pressed:translate-none`}
              data-popover-option
              aria-pressed={!props.epicID ? "true" : "false"}
              disabled={props.pending || props.trashed}
              onClick={() => {
                props.onAssignEpic(null);
                props.onFinish();
              }}
            >
              <span>{t("tickets.noEpic")}</span>
              <Show when={!props.epicID}>
                <Icon name="check" />
              </Show>
            </button>
          </Show>
          <For each={props.epics}>
            {(candidate) => (
              <button
                type="button"
                class={`quiet-button ${menuItemClass} aria-pressed:bg-accent aria-pressed:translate-none`}
                data-popover-option
                aria-pressed={props.epicID === candidate.id ? "true" : "false"}
                disabled={props.pending || props.trashed}
                onClick={() => {
                  props.onAssignEpic(candidate.id);
                  props.onFinish();
                }}
              >
                <span>{candidate.title}</span>
                <Show when={props.epicID === candidate.id}>
                  <Icon name="check" />
                </Show>
              </button>
            )}
          </For>
          <Show when={props.query.trim() && !props.epics.length}>
            <p class="ticket-picker-empty m-0 p-3 text-ink-muted">{t("tickets.noMatchingEpics")}</p>
          </Show>
        </Show>
        <Show when={props.view === "dependency"}>
          <For each={props.dependencies}>
            {(candidate) => (
              <button
                type="button"
                class={`quiet-button ${menuItemClass} aria-pressed:bg-accent aria-pressed:translate-none`}
                data-popover-option
                disabled={props.pending || props.trashed || props.dependenciesAdmitted}
                onClick={async () => {
                  if (await props.onAddDependency(candidate.id)) props.onFinish();
                }}
              >
                <span>{candidate.title}</span>
              </button>
            )}
          </For>
          <Show when={!props.dependencies.length}>
            <p class="ticket-picker-empty m-0 p-3 text-ink-muted">
              {t("tickets.noMatchingTickets")}
            </p>
          </Show>
          <p class="ticket-picker-empty m-0 p-3 text-ink-muted">
            {t("tickets.depsAlreadyDependentHint")}
          </p>
        </Show>
      </div>
    </>
  );
}

export function TicketSecondaryActions(props: {
  epics: readonly Epic[];
  epicID: string | null | undefined;
  pending: boolean;
  pullRequestUrl: string | undefined;
  failure: string | undefined;
  cleanupError: string | undefined;
  canStop: boolean;
  onAssignEpic(id: string | null): void;
  onStop(): void;
  dependencies: TicketDependencyPickerProps;
  trashed: boolean;
  onTrash(): void;
  historyAvailable: boolean;
  historyOpen: boolean;
  onHistory(): void;
  technicalAvailable?: boolean | undefined;
  technicalOpen?: boolean | undefined;
  onTechnicalNotes?: (() => void) | undefined;
  converted: boolean;
  requestDetails?: JSX.Element;
  people?: JSX.Element;
  reviewSourceURL?: string | undefined;
  onReloadReview?: (() => void) | undefined;
  onRetryReview?: (() => void) | undefined;
  onConnectLocalAgent?: (() => void) | undefined;
  compactActions?: readonly TicketHeaderAction[];
}) {
  const [view, setView] = createSignal<ActionView | undefined>();
  const [query, setQuery] = createSignal("");
  const matches = (title: string) =>
    query()
      .toLocaleLowerCase()
      .trim()
      .split(/\s+/)
      .every((term) => title.toLocaleLowerCase().includes(term));
  const epics = () => props.epics.filter((candidate) => matches(candidate.title));
  const dependencies = () =>
    props.dependencies.candidates.filter((candidate) => matches(candidate.title));
  const gitURL = () => forgejoSsoURL(props.reviewSourceURL ?? props.pullRequestUrl);
  const show = (next: ActionView) => {
    setQuery("");
    setView(next);
  };
  const close = () => setView(undefined);
  const finish = () => {
    close();
  };
  return (
    <div class="ticket-secondary-actions flex items-center gap-1">
      <Popover
        open={Boolean(view())}
        onOpenChange={(next) => {
          if (next) show("actions");
          else close();
        }}
      >
        <PopoverTrigger
          class="workspace-action workspace-menu-trigger"
          aria-label={t("tickets.ticketActions")}
          title={t("tickets.ticketActions")}
        >
          <Icon name="more" />
        </PopoverTrigger>
        <PopoverContent
          class={`ticket-action-menu glass-menu grid max-h-96 grid-cols-[minmax(0,1fr)] gap-1 font-sans text-sm font-normal leading-[var(--leading-body)] text-ink [&_svg]:size-4 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round] ${
            view() === "actions"
              ? "w-[min(17rem,calc(100vw-var(--space-12)))]"
              : "w-[min(21rem,calc(100vw-var(--space-12)))]"
          }`}
          align="end"
          aria-label={actionViewLabel(view())}
        >
          <Show when={view() === "actions"}>
            <div class="ticket-menu-people-row mb-0.5 border-b border-line-subtle pb-1 empty:hidden [&:not(:has(button,p))]:hidden [&_.ticket-attention-controls]:w-full [&_.ticket-attention-controls]:justify-start [&_.ticket-people]:w-full [&_.ticket-people]:justify-start [&_.ticket-person-trigger]:w-full [&_.ticket-person-trigger]:max-w-none [&_.ticket-person-trigger]:justify-start [&_.ticket-person-trigger]:gap-2 [&_.ticket-person-trigger]:rounded-menu-item [&_.ticket-person-trigger]:px-3 [&_.ticket-person-trigger]:py-1.5 [&_.ticket-person-trigger]:text-sm [&_.ticket-person-trigger]:font-normal [&_.ticket-person-trigger]:text-ink [&_.ticket-person-trigger:hover:not(:disabled):not([aria-disabled='true'])]:bg-accent [&_.ticket-person-trigger:hover:not(:disabled):not([aria-disabled='true'])]:text-ink [&_.ticket-person-trigger[aria-expanded='true']]:bg-accent [&_.ticket-person-trigger[aria-expanded='true']]:text-ink">
              {props.people}
            </div>
            <For each={props.compactActions ?? []} keyed={(action) => action.id}>
              {(action) => (
                <button
                  type="button"
                  role="menuitem"
                  class={`quiet-button ticket-compact-action hidden w-full min-w-0 items-center gap-2 rounded-menu-item border-0 bg-transparent bg-none py-1.5 pe-3 ps-[calc(var(--space-3)+var(--space-4)+var(--space-2))] text-left font-[inherit] no-underline shadow-none backdrop-blur-none hover:bg-accent hover:translate-none max-[760px]:flex [&>span]:min-w-0 [&>span]:flex-1 [&>span]:[overflow-wrap:anywhere]`}
                  disabled={action().disabled}
                  title={action().title}
                  onClick={() => {
                    finish();
                    action().run();
                  }}
                >
                  <span>{localizeTicketActionLabel(action().label)}</span>
                </button>
              )}
            </For>
            <Show when={props.onReloadReview}>
              <SecondaryMenuButton
                icon="history"
                label={t("tickets.reloadReview")}
                onClick={() => {
                  finish();
                  props.onReloadReview?.();
                }}
              />
            </Show>
            <Show when={props.onRetryReview}>
              <SecondaryMenuButton
                icon="agent"
                label={t("tickets.retryAutoReview")}
                disabled={props.pending}
                onClick={() => {
                  finish();
                  props.onRetryReview?.();
                }}
              />
            </Show>
            <Show when={props.requestDetails}>
              <SecondaryMenuButton
                icon="ticket"
                label={t("tickets.requestDetails")}
                onClick={() => show("request")}
              />
            </Show>
            <Show when={props.onConnectLocalAgent && !props.trashed && !props.converted}>
              <SecondaryMenuButton
                icon="agent"
                label={t("workspace.localAgentMenuAction")}
                onClick={() => {
                  finish();
                  props.onConnectLocalAgent?.();
                }}
              />
            </Show>
            <Show when={props.technicalAvailable && props.onTechnicalNotes}>
              <SecondaryMenuButton
                icon="file"
                label={t("tickets.technicalNotes")}
                expanded={Boolean(props.technicalOpen)}
                onClick={() => {
                  props.onTechnicalNotes?.();
                  close();
                }}
              />
            </Show>
            <Show when={props.historyAvailable}>
              <SecondaryMenuButton
                icon="history"
                label={t("tickets.history")}
                class="quiet-button history-trigger cursor-pointer text-ink-muted focus-visible:bg-code focus-visible:text-ink aria-expanded:bg-code aria-expanded:text-ink"
                expanded={props.historyOpen}
                onClick={() => {
                  props.onHistory();
                  close();
                }}
              />
            </Show>
            <Show when={!props.converted}>
              <SecondaryMenuButton
                icon="epic"
                label={t("tickets.assignToEpicMenu")}
                disabled={props.pending || props.trashed}
                chevron
                onClick={() => show("epic")}
              />
              <Show when={!props.trashed && props.dependencies.candidates.length}>
                <SecondaryMenuButton
                  icon="link"
                  label={
                    props.dependencies.admitted
                      ? t("tickets.depsFixedOnceStarted")
                      : t("tickets.addDependencyMenu")
                  }
                  disabled={props.pending || props.dependencies.admitted}
                  chevron={!props.dependencies.admitted}
                  onClick={() => show("dependency")}
                />
              </Show>
              <Show when={gitURL()}>
                {(href) => (
                  <a
                    role="menuitem"
                    class={`${menuItemClass} text-ink pointer-coarse:inline-flex pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:items-center`}
                    href={href()}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Icon name="external" />
                    <span>{t("tickets.openInGit")}</span>
                  </a>
                )}
              </Show>
              <Show when={props.canStop}>
                <SecondaryMenuButton
                  icon="stop"
                  label={t("tickets.stopImplementation")}
                  disabled={props.pending}
                  onClick={() => {
                    props.onStop();
                    finish();
                  }}
                />
              </Show>
              <Show when={props.failure || props.cleanupError}>
                <SecondaryMenuButton
                  icon="settings"
                  label={t("tickets.diagnostics")}
                  onClick={() => show("diagnostics")}
                />
              </Show>
              <Show when={!props.trashed}>
                <hr class="ticket-menu-separator mx-2 my-1 h-px border-0 bg-line-subtle" />
                <SecondaryMenuButton
                  icon="trash"
                  label={t("tickets.moveToTrash")}
                  class="danger-link"
                  disabled={props.pending}
                  onClick={() => {
                    props.onTrash();
                    finish();
                  }}
                />
              </Show>
            </Show>
          </Show>
          <Show when={view() !== "actions"}>
            <header class="ticket-picker-header flex min-w-0 items-center gap-2 px-2 py-1 font-medium [&_svg]:rotate-90">
              <button
                type="button"
                class="bare-icon"
                aria-label={t("tickets.backToTicketActions")}
                onClick={() => show("actions")}
              >
                <Icon name="chevron" />
              </button>
              <span>{actionViewLabel(view())}</span>
            </header>
            <Show when={view() === "request"}>{props.requestDetails}</Show>
            <Show when={view() === "epic" || view() === "dependency"}>
              <TicketSecondaryPicker
                view={view() === "epic" ? "epic" : "dependency"}
                query={query()}
                onQuery={setQuery}
                epics={epics()}
                epicID={props.epicID}
                pending={props.pending}
                trashed={props.trashed}
                onAssignEpic={props.onAssignEpic}
                dependencies={dependencies()}
                dependenciesAdmitted={props.dependencies.admitted}
                onAddDependency={props.dependencies.onAdd}
                onFinish={finish}
              />
            </Show>
            <Show when={view() === "diagnostics"}>
              <div class="ticket-diagnostics m-0 p-3 text-ink-muted [&_p]:m-0 [&_p]:[overflow-wrap:anywhere]">
                <Show when={props.failure}>
                  <p>{plainFailureMessage(props.failure ?? "")}</p>
                </Show>
                <Show when={props.cleanupError}>
                  <p>{t("tickets.diagnosticsResourceCleanup", { error: props.cleanupError })}</p>
                </Show>
              </div>
            </Show>
          </Show>
        </PopoverContent>
      </Popover>
    </div>
  );
}
