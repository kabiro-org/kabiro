import { For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Input } from "../ui/input";

export type TargetAdvancedTabProps = {
  visible: boolean;
  visibleSavedSecrets: readonly string[];
  onRemoveSavedSecret: (key: string) => void;
  secretRows: ReadonlyArray<{ name: string; value: string }>;
  onAddSecretRow: () => void;
  onUpdateSecretRow: (idx: number, field: "name" | "value", val: string) => void;
  onRemoveSecretRow: (idx: number) => void;
  stackConfigRows: ReadonlyArray<{ key: string; value: string }>;
  onAddStackConfigRow: () => void;
  onUpdateStackConfigRow: (idx: number, field: "key" | "value", val: string) => void;
  onRemoveStackConfigRow: (idx: number) => void;
  workingDir: string;
  onWorkingDirChange: (val: string) => void;
  stackName: string;
  onStackNameChange: (val: string) => void;
  stateBackendUrl: string;
  onStateBackendUrlChange: (val: string) => void;
  externalSecretRefs: string;
  onExternalSecretRefsChange: (val: string) => void;
};

export function TargetAdvancedTab(props: TargetAdvancedTabProps) {
  return (
    <div class={props.visible ? "grid gap-4" : "hidden"}>
      <div class="grid gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-ink-muted">
            {t("desktop.deployTargetsRuntimeSecrets")}
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
            onClick={() => props.onAddSecretRow()}
          >
            + {t("desktop.deployTargetsAddSecret")}
          </button>
        </div>

        <Show when={props.visibleSavedSecrets.length > 0}>
          <div class="grid gap-1.5">
            <span class="text-[11px] text-ink-faint">{t("desktop.deployTargetsSavedSecrets")}</span>
            <div class="flex flex-wrap gap-1.5">
              <For each={props.visibleSavedSecrets}>
                {(key) => (
                  <span class="inline-flex items-center gap-1 rounded-[5px] border border-line-subtle bg-window px-2 py-0.5 font-mono text-[10.5px] text-ink">
                    <span>{key}</span>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent p-0 text-ink-faint shadow-none hover:text-danger"
                      aria-label={`Remove saved secret ${key}`}
                      onClick={() => props.onRemoveSavedSecret(key)}
                    >
                      ×
                    </button>
                  </span>
                )}
              </For>
            </div>
          </div>
        </Show>

        <For each={props.secretRows}>
          {(row, idx) => (
            <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
              <Input
                class="h-8 font-mono text-xs"
                placeholder="DATABASE_URL"
                value={row.name}
                onValueChange={(val) => props.onUpdateSecretRow(idx(), "name", val)}
              />
              <Input
                type="password"
                class="h-8 font-mono text-xs"
                placeholder="secret value"
                value={row.value}
                onValueChange={(val) => props.onUpdateSecretRow(idx(), "value", val)}
              />
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1.5 text-ink-faint hover:text-danger"
                aria-label="Remove secret"
                onClick={() => props.onRemoveSecretRow(idx())}
              >
                ×
              </button>
            </div>
          )}
        </For>
      </div>

      <div class="grid gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-ink-muted">
            {t("desktop.deployTargetsStackConfig")}
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent text-xs font-medium text-river-deep hover:underline"
            onClick={() => props.onAddStackConfigRow()}
          >
            + {t("desktop.deployTargetsAddConfig")}
          </button>
        </div>
        <For each={props.stackConfigRows}>
          {(row, idx) => (
            <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-2">
              <Input
                class="h-8 font-mono text-xs"
                placeholder="accountId / publicUrl"
                value={row.key}
                onValueChange={(val) => props.onUpdateStackConfigRow(idx(), "key", val)}
              />
              <Input
                class="h-8 font-mono text-xs"
                placeholder="value"
                value={row.value}
                onValueChange={(val) => props.onUpdateStackConfigRow(idx(), "value", val)}
              />
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1.5 text-ink-faint hover:text-danger"
                aria-label="Remove config"
                onClick={() => props.onRemoveStackConfigRow(idx())}
              >
                ×
              </button>
            </div>
          )}
        </For>
      </div>

      <div class="grid gap-3 sm:grid-cols-2">
        <label class="grid gap-1">
          <span class="text-xs text-ink-muted">{t("desktop.deployTargetsFieldWorkingDir")}</span>
          <Input
            class="h-8 font-mono text-xs"
            value={props.workingDir}
            onValueChange={props.onWorkingDirChange}
          />
        </label>
        <label class="grid gap-1">
          <span class="text-xs text-ink-muted">{t("desktop.deployTargetsFieldStack")}</span>
          <Input
            class="h-8 font-mono text-xs"
            placeholder="prod-eu-production"
            value={props.stackName}
            onValueChange={props.onStackNameChange}
          />
        </label>
      </div>

      <label class="grid gap-1">
        <span class="text-xs text-ink-muted">{t("desktop.deployTargetsFieldStateBackend")}</span>
        <Input
          class="h-8 font-mono text-xs"
          placeholder="Empty = Kabiro Garage encrypted state"
          value={props.stateBackendUrl}
          onValueChange={props.onStateBackendUrlChange}
        />
      </label>

      <label class="grid gap-1">
        <span class="text-xs text-ink-muted">{t("desktop.deployTargetsFieldExternalRefs")}</span>
        <Input
          class="h-8 font-mono text-xs"
          placeholder="aws-secretsmanager://prod/app, vault://kv/prod"
          value={props.externalSecretRefs}
          onValueChange={props.onExternalSecretRefsChange}
        />
      </label>
    </div>
  );
}
