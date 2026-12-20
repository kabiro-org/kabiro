import type { JSX } from "@solidjs/web";
import { For } from "solid-js";
import type { SystemTopologyNode } from "#domain/system-topology";
import { formatTime, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { EvidencePathChips, SystemComponentIcon } from "./system-panels";
import { HEALTH_META, KIND_META, nodeFacts } from "./system-view";

const LINK_BTN =
  "inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5";

const InspectorSection = (p: { label?: string; children: JSX.Element }) => (
  <div class="grid gap-1.5 border-b border-line-subtle pb-4">
    {p.label && <span class="text-[11px] text-ink-faint">{p.label}</span>}
    {p.children}
  </div>
);

export function NodeInspectorDrawer(props: {
  node: SystemTopologyNode;
  onClose: () => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenReleases?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onEditInCoding?: (() => void) | undefined;
  onDraftTicket?: (() => void) | undefined;
}) {
  const health = () => HEALTH_META[props.node.health];
  const facts = () => nodeFacts(props.node);

  return (
    <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-subpane lg:border-t-0 lg:border-l">
      <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <SystemComponentIcon
            id={props.node.id}
            label={props.node.label}
            kind={props.node.kind}
            brandSize={22}
            unboxedBrand
            boxClass="inline-grid size-7 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-4"
          />
          <div class="grid min-w-0">
            <h2 class="m-0 truncate font-sans text-sm font-semibold text-ink">
              {props.node.label}
            </h2>
            <div class="flex items-center gap-1.5 text-[11px] text-ink-muted">
              <span class={["size-1.5 flex-none rounded-full", health()[0]]} />
              <span>{t(health()[1])}</span>
              <span>·</span>
              <span>{props.node.tech || t(KIND_META[props.node.kind][1])}</span>
            </div>
          </div>
        </div>
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent px-1 text-sm text-ink-muted hover:text-ink"
          aria-label="Close inspector"
          onClick={() => props.onClose()}
        >
          ×
        </button>
      </div>
      <div class="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-5 py-4">
        {props.node.subtitle && (
          <p class="m-0 border-b border-line-subtle pb-4 text-xs leading-relaxed text-ink-soft">
            {props.node.subtitle}
          </p>
        )}
        {facts().length > 0 && (
          <dl class="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-line-subtle pb-4 text-xs">
            <For each={facts()} keyed={(f) => f.label}>
              {(fact) => (
                <div>
                  <dt class="text-[11px] text-ink-faint">{fact().label}</dt>
                  <dd
                    class={[
                      "m-0 mt-0.5 font-mono font-medium text-ink",
                      { "tabular-nums": fact().tabular },
                    ]}
                  >
                    {fact().value}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        )}
        {props.node.evidencePaths.length > 0 && (
          <InspectorSection label={t("desktop.systemFieldSource")}>
            <EvidencePathChips paths={props.node.evidencePaths} stack onOpenIDE={props.onOpenIDE} />
          </InspectorSection>
        )}
        {props.node.recentIncidents.length > 0 && (
          <InspectorSection>
            <span class="text-[11px] font-semibold uppercase tracking-[0.04em] text-ink-faint">
              {t("desktop.systemRecentIncidents")}
            </span>
            <div class="divide-y divide-line-subtle">
              <For each={props.node.recentIncidents} keyed={(inc) => inc.id}>
                {(inc) => (
                  <div class="grid gap-1 py-2 text-xs">
                    <div class="flex items-start justify-between gap-2">
                      <span class="font-medium text-ink">{inc().title}</span>
                      <span class="font-mono text-[10px] text-ink-faint">
                        {formatTime(inc().createdAt)}
                      </span>
                    </div>
                    {(inc().route || inc().version) && (
                      <span class="font-mono text-[10.5px] text-ink-muted">
                        {[inc().version, inc().route].filter(Boolean).join(" · ")}
                      </span>
                    )}
                    {inc().ticketId && props.onOpenTicket && (
                      <button
                        type="button"
                        class="w-fit cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                        onClick={() => props.onOpenTicket?.(inc().ticketId as string)}
                      >
                        {t("desktop.openTicket")} →
                      </button>
                    )}
                  </div>
                )}
              </For>
            </div>
          </InspectorSection>
        )}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div class="flex items-center gap-1">
            {props.node.kind === "release" && props.onOpenReleases && (
              <button type="button" class={LINK_BTN} onClick={() => props.onOpenReleases?.()}>
                <Icon name="release" />
                <span>{t("desktop.systemOpenReleases")}</span>
              </button>
            )}
            {props.onDraftTicket && (
              <button type="button" class={LINK_BTN} onClick={() => props.onDraftTicket?.()}>
                <Icon name="ticket" />
                <span>{t("desktop.systemDraftTicket")}</span>
              </button>
            )}
          </div>
          {props.onEditInCoding && (
            <button
              type="button"
              class="quiet-button h-7.5 px-2.5 text-xs font-medium"
              onClick={() => props.onEditInCoding?.()}
            >
              <Icon name="ide" />
              <span>{t("desktop.systemEditInCoding")}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
