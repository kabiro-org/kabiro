import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { DeployTargetProvider } from "#domain/project/deploy-targets";
import {
  generateBlueprintPulumiFiles,
  type SystemBlueprintComponent,
  type SystemTopologyNode,
} from "#domain/project/system-topology";
import { ProviderIcon } from "../deploy-targets/provider-icon";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { CodeSnippetBlock } from "../project-agents/code-snippet-block";
import { Input } from "../ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { ChoiceSelect } from "../ui/select";

const PROVIDER_OPTIONS: ReadonlyArray<{ value: DeployTargetProvider; label: string }> = [
  { value: "hetzner", label: "Hetzner Cloud" },
  { value: "aws", label: "AWS" },
  { value: "kubernetes", label: "Kubernetes" },
  { value: "cloudflare", label: "Cloudflare" },
  { value: "gcp", label: "Google Cloud" },
  { value: "azure", label: "Azure" },
];

/**
 * Tab-free Linear property inspector for a Blueprint draft component on the canvas.
 * Keeps the side panel calm and focused; full Pulumi TS code opens in the spacious
 * full-width BlueprintCodeWorkspace so lines are never cramped or truncated.
 */
export function BlueprintInspectorSection(props: {
  projectName: string;
  component: SystemBlueprintComponent;
  allNodes: readonly SystemTopologyNode[];
  defaultProvider: DeployTargetProvider;
  syncNotice: string;
  onUpdate: (next: SystemBlueprintComponent) => void;
  onRemove: (id: string) => void;
  onOpenCodeView: () => void;
  onRefineWithAI: (prompt: string) => void;
}) {
  const otherTargets = createMemo(() =>
    props.allNodes.filter((n) => n.id !== props.component.id && n.kind !== "release"),
  );

  function toggleConnection(targetId: string) {
    const current = props.component.connectsTo;
    const next = current.includes(targetId)
      ? current.filter((id) => id !== targetId)
      : [...current, targetId];
    props.onUpdate({ ...props.component, connectsTo: next });
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="min-h-0 flex-1 overflow-y-auto">
        <div class="grid gap-4">
          <label class="grid gap-1">
            <span class="text-[11px] font-medium text-ink-faint">
              {t("desktop.systemBlueprintName")}
            </span>
            <Input
              class="h-8 text-xs"
              value={props.component.name}
              onValueChange={(val) => props.onUpdate({ ...props.component, name: val })}
            />
          </label>

          <div class="grid grid-cols-2 gap-2.5">
            <Show when={props.component.kind !== "datastore" || props.component.port !== undefined}>
              <label class="grid gap-1">
                <span class="text-[11px] font-medium text-ink-faint">
                  {t("desktop.systemBlueprintPort")}
                </span>
                <Input
                  type="number"
                  class="h-8 font-mono text-xs"
                  value={String(props.component.port ?? 3000)}
                  onValueChange={(val) => {
                    const num = Number(val);
                    if (Number.isFinite(num) && num >= 1 && num <= 65535) {
                      props.onUpdate({ ...props.component, port: Math.round(num) });
                    }
                  }}
                />
              </label>
            </Show>

            <Show
              when={props.component.kind === "datastore"}
              fallback={
                <label class="grid gap-1">
                  <span class="text-[11px] font-medium text-ink-faint">
                    {t("desktop.systemBlueprintReplicas")}
                  </span>
                  <Input
                    type="number"
                    class="h-8 font-mono text-xs"
                    value={String(props.component.replicas ?? 1)}
                    onValueChange={(val) => {
                      const num = Number(val);
                      if (Number.isFinite(num) && num >= 1 && num <= 50) {
                        props.onUpdate({ ...props.component, replicas: Math.round(num) });
                      }
                    }}
                  />
                </label>
              }
            >
              <label class="grid gap-1">
                <span class="text-[11px] font-medium text-ink-faint">
                  {t("desktop.systemBlueprintSize")}
                </span>
                <ChoiceSelect
                  aria-label={t("desktop.systemBlueprintSize")}
                  class="min-h-8 py-1 text-xs"
                  value={props.component.size ?? "small"}
                  options={[
                    { value: "small", label: "Small" },
                    { value: "medium", label: "Medium" },
                    { value: "large", label: "Large" },
                  ]}
                  onChange={(val) =>
                    props.onUpdate({
                      ...props.component,
                      size: val as "small" | "medium" | "large",
                    })
                  }
                />
              </label>
            </Show>
          </div>

          {/* Visual Wire Connections */}
          <Show when={otherTargets().length > 0}>
            <div class="grid gap-2 border-t border-line-subtle pt-3.5">
              <span class="text-[11px] font-medium text-ink-faint">
                {t("desktop.systemBlueprintConnectTo")}
              </span>
              <div class="flex flex-wrap gap-1.5">
                <For each={otherTargets()}>
                  {(targetNode) => {
                    const wired = () => props.component.connectsTo.includes(targetNode.id);
                    return (
                      <button
                        type="button"
                        data-wired={wired() ? "true" : "false"}
                        class="inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] border border-line-subtle bg-window px-2.5 py-1 text-[11px] font-medium text-ink-muted shadow-none transition-colors hover:border-line-strong hover:text-ink data-[wired=true]:border-river-deep/60 data-[wired=true]:bg-accent data-[wired=true]:text-river-deep"
                        onClick={() => toggleConnection(targetNode.id)}
                      >
                        <span class="font-mono text-[10px]">{wired() ? "✓" : "+"}</span>
                        <span class="truncate">{targetNode.label}</span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>
          </Show>

          <Show when={props.syncNotice}>
            {(msg) => (
              <div class="rounded-[6px] border border-line-subtle bg-window px-3 py-2 text-[11px] text-ink-soft">
                {msg()}
              </div>
            )}
          </Show>
        </div>
      </div>

      {/* Calm Linear Footer — single crisp non-wrapping utility row */}
      <footer class="mt-4 flex flex-none items-center justify-between gap-2 border-t border-line-subtle pt-3">
        <div class="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            class="inline-flex h-7.5 min-w-0 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5 [&_svg]:shrink-0"
            onClick={() =>
              props.onRefineWithAI(
                `Refine the Pulumi TypeScript infrastructure in \`infra/\` for **${props.projectName}** targeting **${props.defaultProvider}**, including component **${props.component.name}** (${props.component.kind})${props.component.connectsTo.length > 0 ? ` connected to ${props.component.connectsTo.join(", ")}` : ""}, with production security and OTLP telemetry.`,
              )
            }
          >
            <Icon name="agent" />
            <span class="truncate">{t("desktop.systemInspectWithAi")}</span>
          </button>

          <Menu>
            <MenuTrigger
              class="inline-grid size-7.5 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
              aria-label={t("desktop.systemMoreActions")}
            >
              <Icon name="more" />
            </MenuTrigger>
            <MenuContent align="start" class="w-44">
              <MenuItem
                value="remove"
                class="text-danger"
                onSelect={() => props.onRemove(props.component.id)}
              >
                {t("desktop.systemBlueprintRemove")}
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>

        <button
          type="button"
          class="inline-flex h-7.5 flex-none cursor-pointer items-center gap-1.5 rounded-[6px] border border-line-subtle bg-transparent px-2.5 text-xs font-medium whitespace-nowrap text-ink shadow-none transition-colors hover:border-line-strong hover:bg-code [&_svg]:size-3.5"
          onClick={() => props.onOpenCodeView()}
        >
          <Icon name="ide" />
          <span>{t("desktop.systemBlueprintTabCode")}</span>
        </button>
      </footer>
    </div>
  );
}

/**
 * Full-bleed, spacious multi-file Pulumi TypeScript preview (infra/index.ts, Pulumi.yaml,
 * package.json) so infrastructure code reads like VS Code / Vercel with zero cramped wrapping.
 */
export function BlueprintCodeWorkspace(props: {
  projectSlug: string;
  components: readonly SystemBlueprintComponent[];
  defaultProvider: DeployTargetProvider;
  syncing: boolean;
  syncNotice: string;
  onSyncToRepo: (provider: DeployTargetProvider) => void;
  onBackToCanvas: () => void;
}) {
  const [previewProvider, setPreviewProvider] = createSignal<DeployTargetProvider>(
    props.defaultProvider,
  );
  const [selectedPath, setSelectedPath] = createSignal<string>("");

  createEffect(
    () => props.defaultProvider,
    (next) => {
      setPreviewProvider(next);
    },
  );

  const files = createMemo(() =>
    generateBlueprintPulumiFiles({
      projectSlug: props.projectSlug || "app",
      provider: previewProvider(),
      components: props.components,
    }),
  );

  const activeFile = createMemo(() => {
    const list = files();
    return (
      list.find((f) => f.path === selectedPath()) ??
      list.find((f) => f.path.endsWith("/index.ts")) ??
      list[0]
    );
  });

  const activeLanguage = createMemo(() => {
    const path = activeFile()?.path ?? "";
    if (path.endsWith(".json")) return "json";
    if (path.endsWith(".yaml") || path.endsWith(".yml")) return "yaml";
    return "typescript";
  });

  return (
    <div class="grid min-h-0 flex-1 grid-cols-1 bg-window md:grid-cols-[232px_minmax(0,1fr)]">
      {/* Left File Explorer & Provider Selector Rail */}
      <aside class="flex min-h-0 flex-col border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_36%,transparent)] md:border-r md:border-b-0">
        <div class="grid gap-2 border-b border-line-subtle px-4 py-3">
          <button
            type="button"
            class="inline-flex w-fit cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs font-medium text-ink-muted shadow-none hover:text-ink"
            onClick={() => props.onBackToCanvas()}
          >
            <span>←</span>
            <span>{t("desktop.systemNavTopology")}</span>
          </button>

          <div class="flex items-center gap-2 pt-1">
            <ProviderIcon provider={previewProvider()} size={16} />
            <div class="min-w-0 flex-1">
              <ChoiceSelect
                aria-label={t("desktop.deployTargetsFieldProvider")}
                class="min-h-7.5 py-0.5 text-xs"
                value={previewProvider()}
                options={PROVIDER_OPTIONS.map((p) => ({ value: p.value, label: p.label }))}
                onChange={(val) => setPreviewProvider(val as DeployTargetProvider)}
              />
            </div>
          </div>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto px-2 py-2.5">
          <div class="px-2 pb-1.5 font-mono text-[10px] font-medium tracking-[0.04em] text-ink-faint uppercase">
            Generated files
          </div>
          <div class="grid gap-0.5">
            <For each={files()}>
              {(file) => {
                const isSelected = () => activeFile()?.path === file.path;
                return (
                  <button
                    type="button"
                    data-active={isSelected() ? "true" : "false"}
                    class="flex w-full cursor-pointer items-center gap-2 rounded-[6px] border-0 bg-transparent px-2.5 py-1.5 text-left font-mono text-xs text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink data-[active=true]:bg-code data-[active=true]:font-medium data-[active=true]:text-ink"
                    onClick={() => setSelectedPath(file.path)}
                  >
                    <span class="truncate">{file.path}</span>
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        <div class="border-t border-line-subtle px-4 py-3">
          <button
            type="button"
            class="inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[6px] border border-line-strong bg-card px-3 text-xs font-medium text-ink shadow-none transition-colors hover:bg-code disabled:opacity-50"
            disabled={props.syncing}
            onClick={() => props.onSyncToRepo(previewProvider())}
          >
            <span>
              {props.syncing
                ? t("desktop.systemBlueprintSyncing")
                : t("desktop.systemBlueprintSync")}
            </span>
          </button>
          <Show when={props.syncNotice}>
            {(msg) => <p class="m-0 mt-2 text-[11px] text-ink-muted">{msg()}</p>}
          </Show>
        </div>
      </aside>

      {/* Full-Width Spacious Syntax-Highlighted File Viewer */}
      <div class="flex min-h-0 flex-1 flex-col p-4">
        <Show when={activeFile()}>
          {(file) => (
            <CodeSnippetBlock
              code={file().content}
              filePath={file().path}
              language={activeLanguage()}
            />
          )}
        </Show>
      </div>
    </div>
  );
}
