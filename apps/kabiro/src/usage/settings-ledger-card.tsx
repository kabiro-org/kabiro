import { For, Show } from "solid-js";
import type { UsageSettingsView } from "#domain/conversation/usage-view";
import { t } from "../i18n/client";
import { SettingsCard } from "../ui/settings-controls";
import { localizeUsagePurpose, tokens, usd } from "./settings-format";

export function UsageLedgerCard(props: { value: UsageSettingsView }) {
  return (
    <Show when={props.value.summary.length}>
      <SettingsCard
        title={
          props.value.detailScope === "own"
            ? t("settingsCore.usageYourModelUsage")
            : t("settingsCore.usageModelUsage")
        }
        description={t("settingsCore.usageModelUsageDescription")}
      >
        <section
          class="usage-table overflow-auto mt-1 border border-line-subtle rounded-md bg-card shadow-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          aria-label={t("settingsCore.usageModelTableAria")}
          tabindex="0"
        >
          <table class="w-full border-collapse text-sm">
            <thead class="[&_th]:text-left [&_th]:px-4 [&_th]:py-2 [&_th]:border-b [&_th]:border-line-subtle [&_th]:align-top [&_th]:text-xs [&_th]:font-semibold [&_th]:text-ink-muted [&_th]:bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)]">
              <tr>
                <th>{t("settingsCore.modelsModelLabel")}</th>
                <th>{t("settingsCore.usageColWork")}</th>
                <th>{t("settingsCore.usageColInputOutput")}</th>
                <th>{t("settingsCore.usageColEstimate")}</th>
              </tr>
            </thead>
            <tbody class="[&_td]:text-left [&_td]:px-4 [&_td]:py-2 [&_td]:border-b [&_td]:border-line-subtle [&_td]:align-top [&_td:first-child]:whitespace-nowrap [&_tr:last-child_td]:border-b-0 [&_small]:block [&_small]:mt-1 [&_small]:text-xs [&_small]:text-ink-muted">
              <For each={props.value.summary}>
                {(row) => (
                  <tr>
                    <td>
                      {row.model}
                      <small>{row.provider}</small>
                    </td>
                    <td class="usage-label capitalize">{localizeUsagePurpose(row.purpose)}</td>
                    <td>
                      {tokens(row.input)} / {tokens(row.output)}
                      <small>
                        {t("settingsCore.usageCacheDetail", {
                          read: tokens(row.cacheRead),
                          write: tokens(row.cacheWrite),
                        })}
                      </small>
                    </td>
                    <td>
                      {row.incomplete
                        ? t("settingsCore.usageEstimateWithUnknown", {
                            amount: usd(row.knownNanoUSD),
                          })
                        : usd(row.knownNanoUSD)}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>
      </SettingsCard>
    </Show>
  );
}
