import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type {
  DeployTargetConnectionTestResult,
  DeployTargetView,
} from "#domain/project/deploy-targets";
import { formatTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { observeKabiroRead, useKabiroReadStatus } from "../../app/zero/reads";
import type { SystemDeployData } from "../../planning/system-topology/system-studio-workspace";
import {
  deleteProjectDeployTarget,
  listProjectDeployTargets,
  scaffoldDeployTargetInfra,
  testDeployTargetConnection,
} from "../../platform/server-functions/deploy-targets";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { ProviderIcon } from "./provider-icon";
import { DeployTargetDialog } from "./target-wizard";
import { deployProviderLabel } from "./target-wizard-state";

export function DeployTargetSettings(props: {
  projectID: string;
  projectSlug?: string | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  autoOpenNew?: boolean | undefined;
  sharedDeployData?: SystemDeployData | null | undefined;
  sharedLoading?: boolean | undefined;
  onAutoOpenConsumed?: (() => void) | undefined;
  onTargetsChanged?: (() => void) | undefined;
}) {
  const [localData, setLocalData] = createSignal<SystemDeployData | null>(null);
  const [localLoading, setLocalLoading] = createSignal(true);
  const [scaffoldingId, setScaffoldingId] = createSignal<string | null>(null);
  const [testingId, setTestingId] = createSignal<string | null>(null);
  const [testResults, setTestResults] = createSignal<
    Record<string, DeployTargetConnectionTestResult>
  >({});
  const [notice, setNotice] = createSignal("");
  const [error, setError] = createSignal("");
  const [formOpen, setFormOpen] = createSignal(false);
  const [editingTarget, setEditingTarget] = createSignal<DeployTargetView | undefined>(undefined);

  const isControlled = () => props.sharedDeployData !== undefined;
  const activeData = createMemo(() =>
    isControlled() ? (props.sharedDeployData ?? localData()) : localData(),
  );
  const targets = createMemo(() => activeData()?.targets ?? []);
  const canManage = createMemo(() => Boolean(activeData()?.canManage));
  const oidcIssuerUrl = createMemo(() => activeData()?.oidcIssuerUrl ?? null);
  const oidcPublicHttpsReady = createMemo(() => Boolean(activeData()?.oidcPublicHttpsReady));
  const loading = createMemo(() =>
    isControlled() ? Boolean(props.sharedLoading) && !activeData() : localLoading(),
  );

  let refreshGeneration = 0;

  async function refresh(silent = false) {
    const projectID = props.projectID;
    if (!projectID) return;
    if (isControlled() && props.onTargetsChanged) {
      props.onTargetsChanged();
      return;
    }
    const generation = ++refreshGeneration;
    if (!silent) setLocalLoading(true);
    setError("");
    try {
      const data = await serverCall(listProjectDeployTargets({ data: [projectID] }));
      if (props.projectID === projectID && generation === refreshGeneration) setLocalData(data);
    } catch (cause) {
      if (props.projectID === projectID && generation === refreshGeneration)
        setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      if (!silent && generation === refreshGeneration) setLocalLoading(false);
    }
  }

  const hasReadProvider = Boolean(useKabiroReadStatus());

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      refreshGeneration++;
      if (!id || active === false || isControlled() || hasReadProvider) return;
      void refresh();
    },
  );

  observeKabiroRead(
    () =>
      !isControlled() && props.active !== false && props.projectID
        ? { projectId: props.projectID, scope: "system", resourceId: props.projectID }
        : null,
    () => refresh(Boolean(untrack(localData))),
  );

  createEffect(
    () => [props.active, props.autoOpenNew, canManage(), loading()] as const,
    ([active, autoOpen, manage, isLoading]) => {
      if (active === false || !autoOpen || isLoading) return;
      if (manage && !formOpen()) openNew();
      props.onAutoOpenConsumed?.();
    },
  );

  function openNew() {
    setEditingTarget(undefined);
    setError("");
    setFormOpen(true);
  }

  function openEdit(target: DeployTargetView) {
    setEditingTarget(target);
    setError("");
    setFormOpen(true);
  }

  async function removeTarget(target: DeployTargetView) {
    setError("");
    setNotice("");
    try {
      await serverCall(deleteProjectDeployTarget({ data: [props.projectID, target.id] }));
      await refresh();
      if (!isControlled()) props.onTargetsChanged?.();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  async function scaffoldTarget(target: DeployTargetView) {
    setScaffoldingId(target.id);
    setError("");
    setNotice("");
    try {
      const res = await serverCall(
        scaffoldDeployTargetInfra({ data: [props.projectID, target.id] }),
      );
      setNotice(
        t("desktop.deployTargetsScaffolded", { branch: res.branch, dir: target.workingDir }),
      );
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setScaffoldingId(null);
    }
  }

  async function testTarget(target: DeployTargetView) {
    setTestingId(target.id);
    setError("");
    try {
      const res = await serverCall(
        testDeployTargetConnection({ data: [props.projectID, target.id] }),
      );
      setTestResults((prev) => ({ ...prev, [target.id]: res }));
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setTestingId(null);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent text-ink">
      <header class="flex h-11 flex-none items-center justify-between gap-3 border-b border-line-subtle px-5">
        <div class="flex min-w-0 items-center gap-2.5">
          <Show
            when={props.headerNav}
            fallback={
              <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.systemNavTargets")}
              </h1>
            }
          >
            {props.headerNav}
          </Show>
        </div>
        <Show when={canManage()}>
          <Button type="button" class="primary-button h-7.5 px-3 text-xs" onClick={openNew}>
            <Icon name="plus" />
            <span>{t("desktop.deployTargetsConnect")}</span>
          </Button>
        </Show>
      </header>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show when={notice()}>
          {(msg) => (
            <div class="border-b border-line-subtle bg-card/60 px-6 py-2 text-xs text-ink-soft">
              {msg()}
            </div>
          )}
        </Show>

        <Show when={error() && !formOpen()}>
          <div class="border-b border-line-danger bg-danger-surface px-6 py-2 text-xs text-danger">
            {error()}
          </div>
        </Show>

        <Show
          when={!loading()}
          fallback={<p class="m-0 px-6 py-8 text-xs text-ink-muted">{t("common.loading")}</p>}
        >
          <Show
            when={targets().length > 0}
            fallback={
              <div class="mx-auto flex max-w-md flex-col items-center justify-center gap-3 px-6 py-24 text-center">
                <span class="inline-grid size-10 place-items-center rounded-xl border border-line-subtle bg-card text-ink-muted [&_svg]:size-5">
                  <Icon name="cloud" />
                </span>
                <p class="m-0 text-xs leading-relaxed text-ink-muted">
                  {t("desktop.deployTargetsEmpty")}
                </p>
                <Show when={canManage()}>
                  <Button type="button" class="quiet-button h-8 px-3 text-xs" onClick={openNew}>
                    <Icon name="plus" />
                    <span>{t("desktop.deployTargetsConnect")}</span>
                  </Button>
                </Show>
              </div>
            }
          >
            <div class="flex items-center justify-between border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-6 py-1.5 font-mono text-[10.5px] font-medium tracking-[0.04em] text-ink-faint uppercase">
              <span>{t("desktop.systemNavTargets")}</span>
              <span>{t("desktop.deployTargetsFieldAuth")}</span>
            </div>

            <div class="divide-y divide-line-subtle border-b border-line-subtle">
              <For each={targets()}>
                {(target) => {
                  const testResult = () => testResults()[target.id];
                  return (
                    <article class="grid gap-2 px-6 py-3 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)]">
                      <div class="flex flex-wrap items-center justify-between gap-4">
                        <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                          <span
                            class={`size-2 flex-none rounded-full ${
                              testResult()
                                ? testResult()?.ok
                                  ? "bg-[var(--color-success)]"
                                  : "bg-[var(--color-danger)]"
                                : target.lastDeployedAt
                                  ? "bg-[var(--color-success)]"
                                  : "bg-ink-faint"
                            }`}
                          />
                          <ProviderIcon provider={target.provider} size={16} />
                          <strong class="text-[13px] font-medium text-ink">{target.name}</strong>
                          <span class="font-mono text-[11px] text-ink-muted">
                            {deployProviderLabel(target.provider)}
                          </span>
                          <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                            {target.environment}
                          </span>
                          <Show when={target.lastReleaseVersion}>
                            {(ver) => (
                              <span class="font-mono text-[11px] text-ink-faint">v{ver()}</span>
                            )}
                          </Show>
                          <Show when={target.liveUrls[0]}>
                            {(url) => (
                              <a
                                href={url()}
                                target="_blank"
                                rel="noopener noreferrer"
                                class="inline-flex items-center gap-1 rounded-pill bg-success-surface px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--color-success)] no-underline hover:opacity-85"
                              >
                                <span class="max-w-[180px] truncate">
                                  {url().replace(/^https?:\/\//, "")}
                                </span>
                                <span>↗</span>
                              </a>
                            )}
                          </Show>
                        </div>

                        <div class="flex flex-none items-center gap-2">
                          <span class="hidden font-mono text-[11px] text-ink-faint md:inline">
                            {target.authMode === "oidc" ? "OIDC" : "OpenBao"} ·{" "}
                            {target.stateBackendMode === "external"
                              ? target.stateBackendUrl
                              : t("desktop.deployTargetsStateGarage")}
                            <Show when={target.lastDeployedAt}>
                              {(at) => ` · ${formatTime(at())}`}
                            </Show>
                          </span>

                          <button
                            type="button"
                            class="inline-flex h-7 cursor-pointer items-center rounded-[6px] border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:bg-code hover:text-ink disabled:opacity-50"
                            disabled={testingId() === target.id}
                            onClick={() => void testTarget(target)}
                          >
                            {testingId() === target.id
                              ? t("desktop.deployTargetsTesting")
                              : t("desktop.deployTargetsTestConnection")}
                          </button>

                          <Show when={canManage()}>
                            <Menu>
                              <MenuTrigger
                                class="inline-grid size-7 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                                aria-label={t("desktop.systemMoreActions")}
                              >
                                <Icon name="more" />
                              </MenuTrigger>
                              <MenuContent align="end" class="w-44">
                                <MenuItem
                                  value="scaffold"
                                  disabled={scaffoldingId() === target.id}
                                  onSelect={() => void scaffoldTarget(target)}
                                >
                                  {scaffoldingId() === target.id
                                    ? t("desktop.deployTargetsScaffolding")
                                    : t("desktop.deployTargetsScaffold")}
                                </MenuItem>
                                <MenuItem value="edit" onSelect={() => openEdit(target)}>
                                  {t("common.edit")}
                                </MenuItem>
                                <MenuItem
                                  value="remove"
                                  class="text-danger"
                                  onSelect={() => void removeTarget(target)}
                                >
                                  {t("common.remove")}
                                </MenuItem>
                              </MenuContent>
                            </Menu>
                          </Show>
                        </div>
                      </div>

                      <Show when={testResult()}>
                        {(res) => (
                          <div
                            class={`flex flex-wrap items-center gap-2 pl-4.5 text-xs ${
                              res().ok ? "text-ink-muted" : "text-danger"
                            }`}
                          >
                            <span>{res().summary}</span>
                            <Show when={res().details.length > 0}>
                              <span class="font-mono text-[10.5px] opacity-75">
                                — {res().details[0]}
                              </span>
                            </Show>
                            <Show when={!res().ok && canManage()}>
                              <button
                                type="button"
                                class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep shadow-none hover:underline"
                                onClick={() => openEdit(target)}
                              >
                                {t("common.edit")} →
                              </button>
                            </Show>
                          </div>
                        )}
                      </Show>
                    </article>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </div>

      <Show when={formOpen()}>
        <DeployTargetDialog
          projectID={props.projectID}
          projectSlug={props.projectSlug}
          editingTarget={editingTarget()}
          oidcIssuerUrl={oidcIssuerUrl()}
          oidcPublicHttpsReady={oidcPublicHttpsReady()}
          onClose={() => setFormOpen(false)}
          onSaved={async () => {
            await refresh();
            if (!isControlled()) props.onTargetsChanged?.();
          }}
        />
      </Show>
    </div>
  );
}
