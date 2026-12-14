import { createSignal, createStore, For, Show } from "solid-js";
import type {
  SpendingCapOverride,
  UsageDeveloperBreakdownRow,
  UsageProjectBreakdownRow,
  UsageSettingsView,
} from "#domain/usage";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { DialogClose } from "../../app/ui/dialog";
import { Input } from "../../app/ui/input";
import { SettingsCard } from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { exportUsage } from "../server-functions/platform";
import {
  CompactPillGroup,
  UsageSpendCell,
  UsageTable,
  UsageTokensCell,
  usd,
  usdCap,
} from "./settings-cards";

function spendPercent(knownNanoUSD: string, capUSD: number | null): number | null {
  if (capUSD === null) return null;
  if (capUSD === 0) return 100;
  return Math.min(100, Math.max(0, Math.round((Number(knownNanoUSD) / (capUSD * 1e9)) * 100)));
}

function CapProgressBadge(props: {
  knownNanoUSD: string;
  capUSD: number | null;
  warning: boolean;
  blocked: boolean;
  label?: string;
}) {
  const pct = () => spendPercent(props.knownNanoUSD, props.capUSD);
  const textTone = () =>
    props.blocked ? "text-danger" : props.warning ? "text-warning" : "text-ink-muted";
  const barTone = () =>
    props.blocked ? "bg-danger" : props.warning ? "bg-warning" : "bg-river-deep";
  return (
    <div class="grid gap-1 min-w-[110px]">
      <div class="flex items-center gap-1.5 text-xs">
        <span class={props.blocked ? "font-semibold text-danger" : "font-medium text-ink"}>
          {props.label ??
            (props.capUSD === null ? t("settingsCore.usageCapUnlimited") : usdCap(props.capUSD))}
        </span>
        <Show when={pct() !== null}>
          <span class={`${textTone()} font-mono text-[11px]`}>{pct()}%</span>
        </Show>
      </div>
      <Show when={pct() !== null}>
        <div class="h-1.5 w-full max-w-[130px] overflow-hidden rounded-pill bg-line-subtle">
          <div class={`h-full ${barTone()}`} style={{ width: `${pct()}%` }} />
        </div>
      </Show>
    </div>
  );
}

export function UsageProjectsCard(props: {
  rows: readonly UsageProjectBreakdownRow[];
  onSelectProject?: ((project: { id: string; name: string }) => void) | undefined;
}) {
  return (
    <Show when={props.rows.length > 0}>
      <SettingsCard
        title={t("settingsCore.usageProjectsTitle")}
        description={t("settingsCore.usageProjectsDescription")}
      >
        <UsageTable
          ariaLabel={t("settingsCore.usageProjectsTableAria")}
          headers={[
            t("settingsCore.usageColProject"),
            t("settingsCore.usageColSpend"),
            t("settingsCore.usageColCap"),
            t("settingsCore.usageColTokens"),
          ]}
        >
          <For each={props.rows}>
            {(row) => (
              <tr>
                <td>
                  <Show
                    when={props.onSelectProject}
                    fallback={<span class="font-medium text-ink">{row.projectName}</span>}
                  >
                    {(selectProject) => (
                      <button
                        type="button"
                        class="border-0 bg-transparent p-0 text-left font-medium text-river-deep hover:underline cursor-pointer"
                        onClick={() =>
                          selectProject()({ id: row.projectID, name: row.projectName })
                        }
                      >
                        {row.projectName}
                      </button>
                    )}
                  </Show>
                  <small>{row.projectSlug}</small>
                </td>
                <UsageSpendCell
                  knownNanoUSD={row.knownNanoUSD}
                  codingNanoUSD={row.codingNanoUSD}
                  agentNanoUSD={row.agentNanoUSD}
                  incomplete={row.incomplete}
                />
                <td>
                  <CapProgressBadge
                    knownNanoUSD={row.knownNanoUSD}
                    capUSD={row.effectiveCapUSD}
                    warning={row.warning}
                    blocked={row.blocked}
                  />
                </td>
                <UsageTokensCell
                  input={row.input}
                  output={row.output}
                  cacheRead={row.cacheRead}
                  cacheWrite={row.cacheWrite}
                />
              </tr>
            )}
          </For>
        </UsageTable>
      </SettingsCard>
    </Show>
  );
}

type CapMode = "inherit" | "unlimited" | "usd";

function DeveloperCapCell(props: {
  row: UsageDeveloperBreakdownRow;
  defaultCapUSD: number | null;
  canEdit: boolean;
  busy: boolean;
  onSave: (userID: string, version: number, cap: SpendingCapOverride) => Promise<boolean>;
}) {
  const [editing, setEditing] = createSignal(false);
  const [mode, setMode] = createSignal<CapMode>(props.row.capOverride?.mode ?? "inherit");
  const [usdDraft, setUsdDraft] = createSignal(
    props.row.capOverride?.mode === "usd" ? String(props.row.capOverride.usd) : "",
  );
  const [saving, setSaving] = createSignal(false);

  const displayLabel = () => {
    const ov = props.row.capOverride;
    if (ov === null) {
      if (props.defaultCapUSD === null && props.row.effectiveCapUSD !== null)
        return usdCap(props.row.effectiveCapUSD);
      return props.defaultCapUSD === null
        ? t("settingsCore.usageCapNoDefault")
        : t("settingsCore.usageCapDefaultTag", { cap: usdCap(props.defaultCapUSD) });
    }
    return ov.mode === "unlimited" ? t("settingsCore.usageCapUnlimited") : usdCap(ov.usd);
  };

  const editable = () =>
    props.canEdit &&
    props.row.kind === "user" &&
    props.row.userID !== null &&
    !props.row.formerMember;

  function openEditor() {
    setMode(props.row.capOverride?.mode ?? "inherit");
    setUsdDraft(
      props.row.capOverride?.mode === "usd"
        ? String(props.row.capOverride.usd)
        : props.defaultCapUSD !== null
          ? String(props.defaultCapUSD)
          : "100",
    );
    setEditing(true);
  }

  async function commit() {
    if (!props.row.userID || saving()) return;
    let next: SpendingCapOverride;
    if (mode() === "inherit") next = null;
    else if (mode() === "unlimited") next = { mode: "unlimited" };
    else {
      const parsed = Number(usdDraft());
      if (!Number.isFinite(parsed) || parsed < 0) return;
      next = { mode: "usd", usd: parsed };
    }
    setSaving(true);
    try {
      if (await props.onSave(props.row.userID, props.row.capVersion, next)) setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  const invalidUsd = () =>
    mode() === "usd" &&
    (usdDraft().trim() === "" || !Number.isFinite(Number(usdDraft())) || Number(usdDraft()) < 0);

  return (
    <Show
      when={props.row.kind === "user" && !props.row.formerMember}
      fallback={<span class="text-xs text-ink-muted">—</span>}
    >
      <Show
        when={editing()}
        fallback={
          <div class="flex items-center gap-2">
            <CapProgressBadge
              knownNanoUSD={props.row.knownNanoUSD}
              capUSD={props.row.effectiveCapUSD}
              warning={props.row.warning}
              blocked={props.row.blocked}
              label={displayLabel()}
            />
            <Show when={editable()}>
              <button
                type="button"
                class="quiet-button h-7! min-h-0! px-2! text-xs!"
                aria-label={t("settingsCore.usageMemberCapEditAria", { name: props.row.name })}
                disabled={props.busy}
                onClick={openEditor}
              >
                {t("common.edit")}
              </button>
            </Show>
          </div>
        }
      >
        <div class="grid gap-1.5 min-w-[200px]">
          <CompactPillGroup
            options={[
              { value: "inherit", label: t("settingsCore.usageCapInheritDefault") },
              { value: "unlimited", label: t("settingsCore.usageCapUnlimited") },
              { value: "usd", label: t("settingsCore.usageCapCustom") },
            ]}
            value={mode()}
            disabled={saving()}
            onChange={setMode}
          />
          <Show when={mode() === "usd"}>
            <div class="flex items-center gap-1.5">
              <Input
                type="number"
                min="0"
                step="any"
                class="w-24! h-7! text-xs!"
                aria-label={t("settingsCore.usageMemberCapEditAria", { name: props.row.name })}
                value={usdDraft()}
                disabled={saving()}
                onValueChange={setUsdDraft}
              />
              <small class="text-xs text-ink-muted">USD</small>
            </div>
          </Show>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              class="primary-button h-7! min-h-0! px-2.5! text-xs!"
              disabled={saving() || invalidUsd()}
              onClick={() => void commit()}
            >
              {saving() ? t("common.saving") : t("settingsCore.usageSaveChanges")}
            </button>
            <button
              type="button"
              class="quiet-button h-7! min-h-0! px-2! text-xs!"
              disabled={saving()}
              onClick={() => setEditing(false)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      </Show>
    </Show>
  );
}

export function UsageDevelopersCard(props: {
  value: UsageSettingsView;
  activeProjectID: string | undefined;
  busy: boolean;
  onSaveMemberCap: (userID: string, version: number, cap: SpendingCapOverride) => Promise<boolean>;
}) {
  const defaultCapUSD = () =>
    props.activeProjectID
      ? (props.value.project?.defaultUserUSD ?? null)
      : props.value.kabiro.defaultUserUSD;
  const personalGlobalScope = () => {
    const found = props.value.scopes.find((s) => s.kind === "installation-user");
    return found && found.capUSD !== null ? found : undefined;
  };
  const description = () =>
    props.value.detailScope === "own"
      ? t("settingsCore.usageDevelopersOwnDesc")
      : props.activeProjectID
        ? t("settingsCore.usageDevelopersProjectDesc")
        : t("settingsCore.usageDevelopersKabiroDesc");

  return (
    <Show when={props.value.developers.length > 0 || Boolean(personalGlobalScope())}>
      <SettingsCard
        title={
          props.value.detailScope === "own"
            ? t("settingsCore.usageDevelopersYourTitle")
            : t("settingsCore.usageDevelopersTitle")
        }
        description={description()}
      >
        <Show when={props.value.detailScope === "own" ? personalGlobalScope() : undefined}>
          {(personal) => (
            <div class="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-line-subtle bg-panel px-4 py-3">
              <div class="grid gap-0.5">
                <strong class="text-xs font-semibold text-ink">
                  {t("settingsCore.usagePersonalGlobalCapLabel")}
                </strong>
                <span class="text-sm font-medium tabular-nums text-ink">
                  {usd(personal().knownNanoUSD)} /{" "}
                  {personal().capUSD !== null
                    ? usdCap(personal().capUSD as number)
                    : t("settingsCore.usageCapUnlimited")}
                </span>
              </div>
              <CapProgressBadge
                knownNanoUSD={personal().knownNanoUSD}
                capUSD={personal().capUSD}
                warning={personal().warning}
                blocked={!personal().allowed}
              />
            </div>
          )}
        </Show>
        <Show when={props.value.developers.length > 0}>
          <UsageTable
            ariaLabel={t("settingsCore.usageDevelopersTableAria")}
            headers={[
              t("settingsCore.usageColDeveloper"),
              t("settingsCore.usageColSpend"),
              t("settingsCore.usageColCap"),
              t("settingsCore.usageColTokens"),
            ]}
          >
            <For each={props.value.developers}>
              {(row) => (
                <tr>
                  <td>
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="font-medium text-ink">
                        {row.kind === "automated"
                          ? t("settingsCore.usageDeveloperAutomated")
                          : row.name}
                      </span>
                      <Show when={row.formerMember}>
                        <span class="px-1.5 py-0.5 rounded-pill text-[10px] font-medium border border-line-subtle text-ink-muted">
                          {t("settingsCore.usageDeveloperFormerMember")}
                        </span>
                      </Show>
                      <Show when={row.kind === "user" && !row.active}>
                        <span class="px-1.5 py-0.5 rounded-pill text-[10px] font-medium border border-line-subtle text-ink-muted">
                          {t("settingsCore.usageDeveloperDisabled")}
                        </span>
                      </Show>
                    </div>
                    <small>
                      {row.kind === "automated"
                        ? t("settingsCore.usageDeveloperAutomatedHint")
                        : (row.email ?? "")}
                    </small>
                  </td>
                  <UsageSpendCell
                    knownNanoUSD={row.knownNanoUSD}
                    codingNanoUSD={row.codingNanoUSD}
                    agentNanoUSD={row.agentNanoUSD}
                    incomplete={row.incomplete}
                  />
                  <td>
                    <DeveloperCapCell
                      row={row}
                      defaultCapUSD={defaultCapUSD()}
                      canEdit={props.value.canEdit}
                      busy={props.busy}
                      onSave={props.onSaveMemberCap}
                    />
                  </td>
                  <UsageTokensCell
                    input={row.input}
                    output={row.output}
                    cacheRead={row.cacheRead}
                    cacheWrite={row.cacheWrite}
                  />
                </tr>
              )}
            </For>
          </UsageTable>
        </Show>
      </SettingsCard>
    </Show>
  );
}

function monthEdgeDates(month: string): { from: string; to: string } {
  const [yStr, mStr] = month.split("-");
  const lastDay = new Date(Date.UTC(Number(yStr), Number(mStr), 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` };
}

export function UsageExportDialog(props: {
  open: boolean;
  projectID: string | null;
  selectedMonth: string;
  canAnonymize: boolean;
  onClose: () => void;
}) {
  const edges0 = monthEdgeDates(props.selectedMonth);
  const [form, setForm] = createStore({
    format: "csv" as "csv" | "json",
    granularity: "summary" as "summary" | "detailed",
    rangeKind: "month" as "month" | "custom",
    fromDate: edges0.from,
    toDate: edges0.to,
    anonymize: false,
    busy: false,
    error: "",
    notice: "",
  });

  createChangeEffect(
    () => [props.open, props.selectedMonth] as const,
    ([open, month]) => {
      const edges = monthEdgeDates(month);
      setForm((s) => {
        s.fromDate = edges.from;
        s.toDate = edges.to;
        if (open) {
          s.error = "";
          s.notice = "";
        }
      });
    },
  );

  async function runExport() {
    if (form.busy) return;
    setForm((s) => {
      s.busy = true;
      s.error = "";
      s.notice = "";
    });
    try {
      const range =
        form.rangeKind === "month"
          ? ({ kind: "month", month: props.selectedMonth } as const)
          : ({ kind: "custom", from: form.fromDate, to: form.toDate } as const);
      const result = await exportUsage({
        data: [
          {
            projectID: props.projectID,
            format: form.format,
            granularity: form.granularity,
            range,
            anonymizeDevelopers: props.canAnonymize ? form.anonymize : false,
          },
        ],
      });
      const url = URL.createObjectURL(new Blob([result.content], { type: result.mimeType }));
      const link = document.createElement("a");
      link.href = url;
      link.download = result.filename;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setForm((s) => {
        s.notice = result.truncated
          ? t("settingsCore.usageExportTruncated", { count: result.rowCount })
          : t("settingsCore.usageExportDone", { count: result.rowCount });
      });
    } catch (cause) {
      setForm((s) => {
        s.error = cause instanceof Error ? cause.message : t("settingsCore.usageExportFailed");
      });
    } finally {
      setForm((s) => {
        s.busy = false;
      });
    }
  }

  return (
    <SettingsDialog
      open={props.open}
      title={t("settingsCore.usageExportTitle")}
      subtitle={t("settingsCore.usageExportSubtitle")}
      onClose={props.onClose}
    >
      <div class="grid gap-4">
        <CompactPillGroup
          label={t("settingsCore.usageExportFormatLabel")}
          options={[
            { value: "csv", label: "CSV" },
            { value: "json", label: "JSON" },
          ]}
          value={form.format}
          disabled={form.busy}
          ariaPressed
          onChange={(v) =>
            setForm((s) => {
              s.format = v;
            })
          }
        />
        <CompactPillGroup
          label={t("settingsCore.usageExportGranularityLabel")}
          options={[
            { value: "summary", label: t("settingsCore.usageExportGranularitySummary") },
            { value: "detailed", label: t("settingsCore.usageExportGranularityDetailed") },
          ]}
          value={form.granularity}
          disabled={form.busy}
          ariaPressed
          onChange={(v) =>
            setForm((s) => {
              s.granularity = v;
            })
          }
        />
        <div class="grid gap-1.5">
          <CompactPillGroup
            label={t("settingsCore.usageExportRangeLabel")}
            options={[
              {
                value: "month",
                label: t("settingsCore.usageExportRangeMonth", { month: props.selectedMonth }),
              },
              { value: "custom", label: t("settingsCore.usageExportRangeCustom") },
            ]}
            value={form.rangeKind}
            disabled={form.busy}
            ariaPressed
            onChange={(next) =>
              setForm((s) => {
                if (next === "custom") {
                  const edges = monthEdgeDates(props.selectedMonth);
                  s.fromDate = edges.from;
                  s.toDate = edges.to;
                }
                s.rangeKind = next;
              })
            }
          />
          <Show when={form.rangeKind === "custom"}>
            <div class="grid grid-cols-2 gap-3 mt-1 max-[520px]:grid-cols-1">
              <label class="grid gap-1 text-xs font-medium text-ink">
                {t("settingsCore.usageExportFromLabel")}
                <Input
                  type="date"
                  value={form.fromDate}
                  disabled={form.busy}
                  onValueChange={(v) =>
                    setForm((s) => {
                      s.fromDate = v;
                    })
                  }
                />
              </label>
              <label class="grid gap-1 text-xs font-medium text-ink">
                {t("settingsCore.usageExportToLabel")}
                <Input
                  type="date"
                  value={form.toDate}
                  disabled={form.busy}
                  onValueChange={(v) =>
                    setForm((s) => {
                      s.toDate = v;
                    })
                  }
                />
              </label>
            </div>
          </Show>
        </div>
        <Show when={props.canAnonymize}>
          <label class="flex items-center gap-2 text-xs text-ink cursor-pointer">
            <Checkbox
              checked={form.anonymize}
              disabled={form.busy}
              onCheckedChange={(checked) =>
                setForm((s) => {
                  s.anonymize = Boolean(checked);
                })
              }
            />
            <span>{t("settingsCore.usageExportAnonymize")}</span>
          </label>
        </Show>
        <Show when={form.error}>
          <p role="alert" class="m-0 text-xs text-danger">
            {form.error}
          </p>
        </Show>
        <Show when={form.notice}>
          <p role="status" class="m-0 text-xs text-ink-muted">
            {form.notice}
          </p>
        </Show>
        <div class="flex items-center justify-end gap-2 pt-1">
          <DialogClose class="quiet-button" disabled={form.busy}>
            {t("common.close")}
          </DialogClose>
          <button
            type="button"
            class="primary-button"
            disabled={form.busy}
            onClick={() => void runExport()}
          >
            {form.busy ? t("settingsCore.usageExporting") : t("settingsCore.usageExportDownload")}
          </button>
        </div>
      </div>
    </SettingsDialog>
  );
}
