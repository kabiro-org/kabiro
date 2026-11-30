import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { InboxItem } from "./contracts";

export function InboxSourceNavigation(props: {
  next: InboxItem | undefined;
  busy: boolean;
  onBack(): void;
  onNext(): void;
}) {
  return (
    <nav
      class="inbox-source-navigation flex flex-none items-center justify-between gap-2 px-4 py-1 border-b border-line-subtle [&_svg]:size-4 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
      aria-label={t("knowledge.inboxQueue")}
    >
      <button type="button" class="workspace-action gap-1 [&>svg]:rotate-90" onClick={props.onBack}>
        <Icon name="chevron" />
        {t("knowledge.inboxBackToInbox")}
      </button>
      <button
        type="button"
        class="workspace-action gap-1 [&>svg]:-rotate-90"
        disabled={props.busy || !props.next}
        title={
          props.next
            ? `${props.next.projectName} · ${props.next.ticketTitle}`
            : t("knowledge.inboxQueueEnd")
        }
        onClick={props.onNext}
      >
        {t("knowledge.inboxNextItem")}
        <Icon name="chevron" />
      </button>
    </nav>
  );
}
