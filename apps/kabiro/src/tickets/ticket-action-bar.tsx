import type { JSX } from "@solidjs/web";
import { children, For } from "solid-js";
import { useAttachmentPending } from "../attachments/ui";
import { t } from "../i18n/client";
import { WorkspaceActionBar } from "../ui/workspace-actions";

export type TicketHeaderAction = {
  id: string;
  label: string;
  disabled?: boolean;
  title?: string | undefined;
  describedBy?: string | undefined;
  primary?: boolean;
  persistent?: boolean;
  danger?: boolean;
  run(): void;
};

/** Frequent actions remain visible; secondary actions stay in the trailing menu. */
export function TicketActionBar(props: {
  actions: readonly TicketHeaderAction[];
  menu?: JSX.Element;
  people?: JSX.Element;
  collapsible?: boolean;
}) {
  const menu = children(() => props.menu);
  const uploading = useAttachmentPending();
  const primary = () => props.actions.find((action) => action.primary)?.id;
  const ordered = () => [
    ...props.actions.filter((action) => action.id === primary()),
    ...props.actions.filter((action) => action.id !== primary()),
  ];
  return (
    <WorkspaceActionBar
      class="ticket-header-actions [&>.ticket-attention-controls]:min-w-[calc(6ch+var(--space-4)+var(--space-2))] max-[760px]:data-[has-primary=true]:data-[collapsible=true]:[&>.ticket-header-action:not([data-primary='true'],[data-persistent='true'])]:hidden"
      label={t("tickets.ticketActions")}
      hasPrimary={Boolean(primary())}
      collapsible={props.collapsible ?? Boolean(menu())}
    >
      <For each={ordered()} keyed={(action) => action.id}>
        {(action) => (
          <button
            type="button"
            class="workspace-action ticket-header-action h-[var(--control-height)] min-h-[var(--control-height)] rounded-pill border border-line-default bg-card px-3 text-sm font-medium text-ink transition-[background,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover hover:not-disabled:text-ink data-[primary=true]:border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] data-[primary=true]:bg-river-deep data-[primary=true]:[background-image:var(--material-primary-sheen)] data-[primary=true]:font-medium data-[primary=true]:text-ink-inverse data-[primary=true]:shadow-primary data-[primary=true]:hover:not-disabled:border-[color-mix(in_srgb,var(--color-river-deep)_56%,white_44%)] data-[primary=true]:hover:not-disabled:bg-river-deep data-[primary=true]:hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] data-[primary=true]:hover:not-disabled:text-ink-inverse data-[danger=true]:border-line-danger data-[danger=true]:bg-card data-[danger=true]:text-danger data-[danger=true]:hover:not-disabled:border-danger data-[danger=true]:hover:not-disabled:bg-danger-surface data-[danger=true]:hover:not-disabled:text-danger pointer-coarse:h-auto pointer-coarse:min-h-[var(--touch-target)]"
            data-primary={action().id === primary() ? "true" : undefined}
            data-persistent={action().persistent ? "true" : undefined}
            data-danger={action().danger ? "true" : undefined}
            disabled={action().disabled || uploading()}
            title={uploading() ? t("tickets.waitFilePreparation") : action().title}
            aria-describedby={action().describedBy}
            onClick={() => action().run()}
          >
            {action().label}
          </button>
        )}
      </For>
      {props.people}
      {menu()}
    </WorkspaceActionBar>
  );
}
