import { createMemo, createSignal, For, Show } from "solid-js";
import type { DeployTargetProvider } from "#domain/project/deploy-targets";
import {
  generateBlueprintPulumiFiles,
  type SystemBlueprintComponent,
  type SystemTopologyNode,
} from "#domain/project/system-topology";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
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
    <div class="grid gap-4">
      {/* Clean Linear 2-Tab Switcher (Configure | Pulumi TS) */}
      <div class="grid grid-cols-2 gap-1 rounded-lg bg-code p-0.5 text-xs">
        <button
          type="button"
          data-active={tab() === "config" ? "true" : "false"}
          class="h-7 cursor-pointer rounded-md border-0 bg-transparent font-medium text-ink-muted transition-colors data-[active=true]:bg-card data-[active=true]:text-ink data-[active=true]:shadow-control"
          onClick={() => setTab("config")}
        >
          {t("desktop.systemBlueprintTabConfig")}
        </button>
        <button
          type="button"
          data-active={tab() === "code" ? "true" : "false"}
          class="h-7 cursor-pointer rounded-md border-0 bg-transparent font-medium text-ink-muted transition-colors data-[active=true]:bg-card data-[active=true]:text-ink data-[active=true]:shadow-control"
          onClick={() => setTab("code")}
        >
          {t("desktop.systemBlueprintTabCode")}
        </button>
      </div>

      <Show
        when={tab() === "config"}
        fallback={
          <div class="grid gap-2.5">
            <ChoiceSelect
              aria-label={t("desktop.deployTargetsFieldProvider")}
              class="min-h-8 py-1 text-xs"
              value={previewProvider()}
              options={PROVIDER_OPTIONS.map((p) => ({ value: p.value, label: p.label }))}
              onChange={(val) => setPreviewProvider(val as DeployTargetProvider)}
            />
            <pre class="m-0 max-h-72 overflow-auto rounded-lg border border-line-subtle bg-code p-3 font-mono text-[10.5px] leading-relaxed text-ink-soft">
              {generatedIndexTs()}
            </pre>
          </div>
        }
      >
        <div class="grid gap-3">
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

          <label class="grid gap-1">
            <span class="text-[11px] font-medium text-ink-faint">
              {t("desktop.deployTargetsFieldProvider")}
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
            <div class="grid gap-1.5 border-t border-line-subtle pt-3">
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
                        class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[wired=true]:border-river-deep data-[wired=true]:bg-accent data-[wired=true]:text-river-deep"
                        onClick={() => toggleConnection(targetNode.id)}
                      >
                        <span>{wired() ? "✓" : "+"}</span>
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
          <div class="rounded-md border border-line-subtle bg-window px-3 py-2 text-[11px] text-ink-soft">
            {msg()}
          </div>
        )}
      </Show>

      {/* Actions */}
      <div class="grid gap-2 border-t border-line-subtle pt-3">
        <Button
          type="button"
          class="primary-button h-8 justify-center text-xs"
          disabled={props.syncing}
          onClick={() => props.onSyncToRepo(previewProvider())}
        >
          <Icon name="check" />
          <span>
            {props.syncing ? t("desktop.systemBlueprintSyncing") : t("desktop.systemBlueprintSync")}
          </span>
        </Button>

        <Button
          type="button"
          class="quiet-button h-8 justify-center text-xs"
          onClick={() =>
            props.onRefineWithAI(
              `Refine the Pulumi TypeScript infrastructure in \`infra/\` for **${props.projectName}** targeting **${previewProvider()}**, including component **${props.component.name}** (${props.component.kind})${props.component.connectsTo.length > 0 ? ` connected to ${props.component.connectsTo.join(", ")}` : ""}, with production security and OTLP telemetry.`,
            )
          }
        >
          <Icon name="agent" />
          <span>{t("desktop.systemInspectWithAi")}</span>
        </Button>

        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent py-1 text-center text-[11px] font-medium text-ink-faint transition-colors hover:text-danger"
          onClick={() => props.onRemove(props.component.id)}
        >
          {t("desktop.systemBlueprintRemove")}
        </button>
      </div>
    </div>
  );
}
