import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import {
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
} from "#domain/project/system-topology";
import { InfraBrandIcon, ProviderIcon } from "../deploy-targets/provider-icon";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { detectInfraBrand, kindIcon } from "./topology-node-card";

export type SystemCanvasToolbarProps = {
  headerNav?: JSX.Element | undefined;
  orchestratorOpen?: boolean | undefined;
  environments: readonly string[];
  envFilter: string;
  onSelectEnv: (env: string) => void;
  targets: readonly DeployTargetView[];
  activeTarget: DeployTargetView | undefined;
  activePromotion: DeployPromotionView | undefined;
  onSelectTarget: (targetId: string) => void;
  addMenuOpen: boolean;
  onToggleAddMenu: () => void;
  onAddComponent: (entry: SystemComponentCatalogItem) => void;
  onHandOffFullSystem: () => void;
  loading: boolean;
  onRefresh: () => void;
  canManageTargetsNav: boolean;
  onOpenTargets: () => void;
  planningTarget: boolean;
  onPlan: () => void;
  onReconcile: () => void;
};

export function SystemCanvasToolbar(props: SystemCanvasToolbarProps) {
  return (
    <header
      class={`flex h-11 flex-none items-center justify-between gap-2 border-b border-line-subtle ${
        props.orchestratorOpen ? "px-3.5" : "px-5"
      }`}
    >
      <div class="flex min-w-0 items-center gap-2">
        <Show
          when={props.headerNav}
          fallback={
            <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
              {t("desktop.systemTitle")}
            </h1>
          }
        >
          <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
          {props.headerNav}
        </Show>
      </div>

      <div class="flex flex-none items-center gap-1.5">
        <Show when={props.environments.length > 1 && !props.orchestratorOpen}>
          <Menu>
            <MenuTrigger
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3"
              title={t("desktop.systemEnvFilter")}
            >
              <span>{props.envFilter === "all" ? t("desktop.systemEnvAll") : props.envFilter}</span>
              <Icon name="chevron" />
            </MenuTrigger>
            <MenuContent align="end" class="w-44">
              <MenuItem value="all" onSelect={() => props.onSelectEnv("all")}>
                {props.envFilter === "all"
                  ? `✓ ${t("desktop.systemEnvAll")}`
                  : t("desktop.systemEnvAll")}
              </MenuItem>
              <For each={props.environments}>
                {(env) => (
                  <MenuItem value={env} onSelect={() => props.onSelectEnv(env)}>
                    {props.envFilter === env ? `✓ ${env}` : env}
                  </MenuItem>
                )}
              </For>
            </MenuContent>
          </Menu>
        </Show>

        <Show when={props.targets.length > 0}>
          <Menu>
            <MenuTrigger
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-accent [&_svg]:size-3"
              title={t("desktop.systemNavTargets")}
            >
              <Show when={props.activeTarget}>
                {(tgt) => <ProviderIcon provider={tgt().provider} size={13} />}
              </Show>
              <span
                class={`truncate ${props.orchestratorOpen ? "max-w-[84px]" : "max-w-[84px] sm:max-w-[140px]"}`}
              >
                {props.activeTarget?.name}
              </span>
              <Show when={props.activeTarget?.lastReleaseVersion}>
                {(ver) => <span class="font-mono text-[10.5px] text-ink-faint">v{ver()}</span>}
              </Show>
              <Icon name="chevron" />
            </MenuTrigger>
            <MenuContent align="end" class="w-56">
              <For each={props.targets}>
                {(item) => (
                  <MenuItem value={item.id} onSelect={() => props.onSelectTarget(item.id)}>
                    <span class="inline-flex items-center gap-2">
                      <ProviderIcon provider={item.provider} size={13} />
                      <span>
                        {item.id === props.activeTarget?.id ? `✓ ${item.name}` : item.name}
                      </span>
                    </span>
                  </MenuItem>
                )}
              </For>
            </MenuContent>
          </Menu>

          <Show when={props.activeTarget?.liveUrls[0]}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                title={url()}
                class="hidden h-7.5 items-center gap-1 rounded-md border border-line-subtle bg-card px-2.5 font-mono text-[11px] font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep md:inline-flex"
              >
                <span class="size-1.5 rounded-full bg-[var(--color-success)]" />
                <span>{t("desktop.deployTargetsVisitLive")}</span>
                <span>↗</span>
              </a>
            )}
          </Show>
        </Show>

        <div class="relative">
          <button
            type="button"
            aria-expanded={props.addMenuOpen ? "true" : "false"}
            aria-label={t("desktop.systemAddComponent")}
            title={t("desktop.systemAddComponent")}
            class={`inline-flex h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[6px] border-0 bg-transparent text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5 ${
              props.orchestratorOpen ? "w-7.5 px-0 2xl:w-auto 2xl:px-2" : "px-2"
            }`}
            onClick={() => props.onToggleAddMenu()}
          >
            <Icon name="plus" />
            <span class={props.orchestratorOpen ? "hidden 2xl:inline" : "hidden sm:inline"}>
              {t("desktop.systemAddComponent")}
            </span>
          </button>

          <Show when={props.addMenuOpen}>
            <div
              role="menu"
              aria-label={t("desktop.systemAddComponentTitle")}
              class="absolute top-[calc(100%+6px)] right-0 z-20 grid w-72 gap-1 rounded-[10px] border border-line-strong bg-[rgb(var(--surface-rgb))]/98 p-2 text-left shadow-float backdrop-blur-md"
            >
              <p class="m-0 px-2 pt-1 pb-1.5 text-[11px] leading-snug text-ink-faint">
                {t("desktop.systemAddComponentMenuHint")}
              </p>
              <For each={SYSTEM_COMPONENT_CATALOG}>
                {(entry) => {
                  const brand = detectInfraBrand(entry.id, entry.label);
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      class="flex cursor-pointer items-start gap-2.5 rounded-[6px] border-0 bg-transparent px-2 py-1.5 text-left shadow-none transition-colors hover:bg-code"
                      onClick={() => props.onAddComponent(entry)}
                    >
                      <span class="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5">
                        <Show when={brand} fallback={<Icon name={kindIcon(entry.kind)} />}>
                          {(b) => <InfraBrandIcon brand={b()} size={14} />}
                        </Show>
                      </span>
                      <span class="grid min-w-0">
                        <strong class="truncate text-xs font-medium text-ink">{entry.label}</strong>
                        <span class="truncate text-[11px] text-ink-muted">{entry.description}</span>
                      </span>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>

        <Show when={!props.orchestratorOpen}>
          <button
            type="button"
            aria-label={t("desktop.systemModelWithAi")}
            title={t("desktop.systemModelWithAi")}
            class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            onClick={() => props.onHandOffFullSystem()}
          >
            <Icon name="agent" />
            <span class="hidden md:inline">{t("desktop.systemModelWithAi")}</span>
          </button>
        </Show>

        <Menu>
          <MenuTrigger
            class="inline-grid size-7.5 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            aria-label={t("desktop.systemMoreActions")}
          >
            <Icon name="more" />
          </MenuTrigger>
          <MenuContent align="end" class="w-48">
            <MenuItem value="refresh" disabled={props.loading} onSelect={() => props.onRefresh()}>
              {t("desktop.systemRefresh")}
            </MenuItem>
            <Show when={props.canManageTargetsNav}>
              <MenuItem value="manage-targets" onSelect={() => props.onOpenTargets()}>
                {t("desktop.deployTargetsManage")}
              </MenuItem>
            </Show>
          </MenuContent>
        </Menu>

        <Show
          when={props.activeTarget}
          fallback={
            <Show when={props.canManageTargetsNav}>
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                onClick={() => props.onOpenTargets()}
              >
                <span>{t("desktop.deployTargetsConnect")}</span>
              </Button>
            </Show>
          }
        >
          <Show
            when={
              props.activePromotion?.state !== "plan_ready" &&
              props.activePromotion?.state !== "planning" &&
              props.activePromotion?.state !== "applying"
            }
          >
            <Button
              type="button"
              class="primary-button h-7.5 px-3 text-xs"
              disabled={props.planningTarget}
              onClick={() =>
                props.activePromotion?.state === "uncertain" ? props.onReconcile() : props.onPlan()
              }
            >
              <Icon name={props.activePromotion?.state === "uncertain" ? "refresh" : "play"} />
              <span>
                {props.activePromotion?.state === "uncertain"
                  ? t("desktop.deployTargetsReconcile")
                  : props.planningTarget
                    ? t("desktop.deployTargetsPlanning")
                    : t("desktop.deployTargetsPlan")}
              </span>
            </Button>
          </Show>
        </Show>
      </div>
    </header>
  );
}
