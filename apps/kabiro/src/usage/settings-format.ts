import type { ComputeTier, ExecutionPolicy } from "#domain/conversation/execution-policy";
import type { UsageSettingsView } from "#domain/conversation/usage-view";
import { formatCurrency, formatNumber, type TranslationKey, t } from "../i18n/client";

export const SPENDING_PRESETS = [null, 50, 200, 500] as const;
export const SANDBOX_PRESETS = [null, 2, 5, 10] as const;

export const COMPUTE_TIERS: ReadonlyArray<{
  readonly value: ComputeTier;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
  readonly recommended?: boolean;
}> = [
  {
    value: "small",
    labelKey: "settingsCore.usageComputeTierSmall",
    specKey: "settingsCore.usageComputeTierSmallSpec",
    descKey: "settingsCore.usageComputeTierSmallDesc",
    recommended: true,
  },
  {
    value: "medium",
    labelKey: "settingsCore.usageComputeTierMedium",
    specKey: "settingsCore.usageComputeTierMediumSpec",
    descKey: "settingsCore.usageComputeTierMediumDesc",
  },
  {
    value: "large",
    labelKey: "settingsCore.usageComputeTierLarge",
    specKey: "settingsCore.usageComputeTierLargeSpec",
    descKey: "settingsCore.usageComputeTierLargeDesc",
  },
];

export const PACKING_MODES: ReadonlyArray<{
  readonly value: 100 | 150 | 200;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
}> = [
  {
    value: 100,
    labelKey: "settingsCore.usageOvercommitStrict",
    specKey: "settingsCore.usageOvercommitStrictSpec",
    descKey: "settingsCore.usageOvercommitStrictDesc",
  },
  {
    value: 150,
    labelKey: "settingsCore.usageOvercommitBalanced",
    specKey: "settingsCore.usageOvercommitBalancedSpec",
    descKey: "settingsCore.usageOvercommitBalancedDesc",
  },
  {
    value: 200,
    labelKey: "settingsCore.usageOvercommitHigh",
    specKey: "settingsCore.usageOvercommitHighSpec",
    descKey: "settingsCore.usageOvercommitHighDesc",
  },
];

const USAGE_PURPOSE_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding: "settingsCore.usagePurposeCoding",
  research: "settingsCore.usagePurposeResearch",
  requirements: "settingsCore.usagePurposeRequirements",
  wiki: "settingsCore.usagePurposeWiki",
  setup: "settingsCore.usagePurposeSetup",
  probe: "settingsCore.usagePurposeProbe",
  learning: "settingsCore.usagePurposeLearning",
};

const COMPUTE_KIND_KEYS: Readonly<Record<string, TranslationKey>> = {
  development: "settingsCore.usageComputeKindDevelopment",
  personal: "settingsCore.usageComputeKindPersonal",
  ticket: "settingsCore.usageComputeKindTicket",
  staging: "settingsCore.usageComputeKindStaging",
  verification: "settingsCore.usageComputeKindVerification",
  publication: "settingsCore.usageComputeKindPublication",
};

export function formatCpu(cpuMilli: number): string {
  const cores = cpuMilli / 1000;
  return `${Number.isInteger(cores) ? cores : Number(cores.toFixed(2))} vCPU`;
}

export function formatMemory(memoryMiB: number): string {
  if (memoryMiB >= 1024 && memoryMiB % 256 === 0) {
    const gib = memoryMiB / 1024;
    return `${Number.isInteger(gib) ? gib : Number(gib.toFixed(2))} GiB`;
  }
  return `${memoryMiB} MiB`;
}

export const usd = (nano: string) =>
  formatCurrency(Number(nano) / 1_000_000_000, "USD", { maximumFractionDigits: 4 });

export const tokens = (count: string) => formatNumber(Number(count));

export function localizeUsagePurpose(purpose: string): string {
  const key = USAGE_PURPOSE_KEYS[purpose];
  return key ? t(key) : purpose;
}

export function localizeComputeKind(kind: string): string {
  const key = COMPUTE_KIND_KEYS[kind];
  return t(key ?? "settingsCore.usageComputeKindSandbox");
}

export function samePolicy(left: ExecutionPolicy, right: ExecutionPolicy) {
  return (
    left.codingUSD === right.codingUSD &&
    left.finishPercent === right.finishPercent &&
    left.sandboxes === right.sandboxes &&
    left.cpuMilli === right.cpuMilli &&
    left.memoryMiB === right.memoryMiB &&
    left.computeTier === right.computeTier &&
    left.overcommitPercent === right.overcommitPercent
  );
}

export const pillClass = (active: boolean) =>
  `inline-flex h-8 min-h-0 items-center px-3 rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-accent text-river-deep"
      : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"
  }`;

export const presetCardClass = (active: boolean) =>
  `flex flex-col items-start gap-1 p-3.5 rounded-md border text-left transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-[color-mix(in_srgb,var(--material-accent)_55%,var(--material-card))] shadow-card"
      : "border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] hover:border-line-strong hover:bg-[color-mix(in_srgb,var(--material-panel)_60%,transparent)]"
  }`;

export function resolveUsageAuthority(
  activeProjectID: string | undefined,
  current: UsageSettingsView | undefined,
) {
  if (!activeProjectID) {
    return {
      label: t("settingsCore.authorityKabiroAdmin"),
      tone: "system" as const,
      detail: t("settingsCore.usageAuthorityKabiroDetail"),
    };
  }
  if (!current) {
    return {
      label: t("common.loading"),
      tone: "readonly" as const,
      detail: t("settingsCore.usageAuthorityLoadingDetail"),
    };
  }
  if (!current.canEdit) {
    return {
      label: t("settingsCore.usageAuthorityViewOnlyLabel"),
      tone: "readonly" as const,
      detail: t("settingsCore.usageAuthorityViewOnlyDetail"),
    };
  }
  return {
    label: t("settingsCore.usageAuthorityProjectLabel"),
    tone: "project" as const,
    detail: t("settingsCore.usageAuthorityProjectDetail"),
  };
}
