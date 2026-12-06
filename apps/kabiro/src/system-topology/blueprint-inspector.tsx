import { createMemo, createSignal, For, Show } from "solid-js";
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

export function BlueprintInspectorSection(props: {
  projectSlug: string;
  projectName: string;
  component: SystemBlueprintComponent;
  allComponents: readonly SystemBlueprintComponent[];
  allNodes: readonly SystemTopologyNode[];
  defaultProvider: DeployTargetProvider;
  syncing: boolean;
  syncNotice: string;
  onUpdate: (next: SystemBlueprintComponent) => void;
  onRemove: (id: string) => void;
  onSyncToRepo: (provider: DeployTargetProvider) => void;
  onRefineWithAI: (prompt: string) => void;
}) {
  const [tab, setTab] = createSignal<"config" | "code">("config");
  const [previewProvider, setPreviewProvider] = createSignal<DeployTargetProvider>(
    props.defaultProvider,
  );

  const otherTargets = createMemo(() =>
    props.allNodes.filter((n) => n.id !== props.component.id && n.kind !== "release"),
  );

  const generatedIndexTs = createMemo(() => {
    const files = generateBlueprintPulumiFiles({
      projectSlug: props.projectSlug || "app",
      provider: previewProvider(),
      components: props.allComponents,
    });
    return files.find((f) => f.path.endsWith("/index.ts"))?.content ?? "";
  });

  function toggleConnection(targetId: string) {
    const current = props.component.connectsTo;
    const next = current.includes(targetId)
      ? current.filter((id) => id !== targetId)
      : [...current, targetId];
    props.onUpdate({ ...props.component, connectsTo: next });
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      {/* Razor-sharp Linear / Vercel flat underline tab bar */}
      <div
        role="tablist"
        class="-mx-5 -mt-4 mb-4 flex flex-none items-center gap-5 border-b border-line-subtle px-5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab() === "config" ? "true" : "false"}
          data-active={tab() === "config" ? "true" : "false"}
          class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
          onClick={() => setTab("config")}
        >
          <span>{t("desktop.systemBlueprintTabConfig")}</span>
          <Show when={tab() === "config"}>
            <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
          </Show>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab() === "code" ? "true" : "false"}
          data-active={tab() === "code" ? "true" : "false"}
          class="relative -mb-px cursor-pointer rounded-none border-0 bg-transparent px-0 py-2.5 text-xs font-medium text-ink-muted shadow-none hover:text-ink data-[active=true]:text-ink"
          onClick={() => setTab("code")}
        >
          <span>{t("desktop.systemBlueprintTabCode")}</span>
          <Show when={tab() === "code"}>
            <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
          </Show>
        </button>
      </div>

      {/* Main Content */}
      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <Show
          when={tab() === "config"}
          fallback={
            <div class="flex min-h-0 flex-1 flex-col gap-3">
              <div class="flex flex-none items-center justify-between gap-2">
                <div class="flex items-center gap-2 text-xs text-ink-muted">
                  <ProviderIcon provider={previewProvider()} size={15} />
                  <span>{t("desktop.deployTargetsFieldProvider")}</span>
                </div>
                <div class="w-40">
                  <ChoiceSelect
                    aria-label={t("desktop.deployTargetsFieldProvider")}
                    class="min-h-7.5 py-0.5 text-xs"
                    value={previewProvider()}
                    options={PROVIDER_OPTIONS.map((p) => ({ value: p.value, label: p.label }))}
                    onChange={(val) => setPreviewProvider(val as DeployTargetProvider)}
                  />
                </div>
              </div>

              <div class="flex min-h-0 flex-1 flex-col">
                <CodeSnippetBlock
                  code={generatedIndexTs()}
                  filePath="infra/index.ts"
                  language="typescript"
                />
              </div>
            </div>
          }
        >
          <div class="grid gap-3.5">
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
              <Show
                when={props.component.kind !== "datastore" || props.component.port !== undefined}
              >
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

            <label class="grid gap-1">
              <span class="flex items-center gap-1.5 text-[11px] font-medium text-ink-faint">
                <ProviderIcon provider={previewProvider()} size={13} />
                <span>{t("desktop.deployTargetsFieldProvider")}</span>
              </span>
              <ChoiceSelect
                aria-label={t("desktop.deployTargetsFieldProvider")}
                class="min-h-8 py-1 text-xs"
                value={previewProvider()}
                options={PROVIDER_OPTIONS.map((p) => ({ value: p.value, label: p.label }))}
                onChange={(val) => setPreviewProvider(val as DeployTargetProvider)}
              />
            </label>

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
                          class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-window px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-strong hover:text-ink data-[wired=true]:border-river-deep/60 data-[wired=true]:bg-accent data-[wired=true]:text-river-deep"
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
          </div>
        </Show>

        <Show when={props.syncNotice}>
          {(msg) => (
            <div class="mt-3 rounded-md border border-line-subtle bg-window px-3 py-2 text-[11px] text-ink-soft">
              {msg()}
            </div>
          )}
        </Show>
      </div>

      {/* Single Calm Linear Footer — ONE secondary action + quiet overflow menu (zero competing primary CTAs) */}
      <footer class="mt-4 flex flex-none items-center justify-between gap-2 border-t border-line-subtle pt-3">
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            onClick={() =>
              props.onRefineWithAI(
                `Refine the Pulumi TypeScript infrastructure in \`infra/\` for **${props.projectName}** targeting **${previewProvider()}**, including component **${props.component.name}** (${props.component.kind})${props.component.connectsTo.length > 0 ? ` connected to ${props.component.connectsTo.join(", ")}` : ""}, with production security and OTLP telemetry.`,
              )
            }
          >
            <Icon name="agent" />
            <span>{t("desktop.systemInspectWithAi")}</span>
          </button>

          <Menu>
            <MenuTrigger
              class="inline-grid size-7.5 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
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
          class="quiet-button h-7.5 px-3 text-xs font-medium"
          disabled={props.syncing}
          onClick={() => props.onSyncToRepo(previewProvider())}
        >
          <span>
            {props.syncing ? t("desktop.systemBlueprintSyncing") : t("desktop.systemBlueprintSync")}
          </span>
        </button>
      </footer>
    </div>
  );
}
