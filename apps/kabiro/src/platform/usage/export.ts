import type { createDatabase } from "#db/client";
import { type UsageExportResult, type UsagePurpose, usageExportCommand } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  authorizeUsageScopeIn,
  monthLocalBounds,
  policyIn,
  usageIncompleteExpr,
  usagePeriodCte,
  usageScopeWhere,
} from "./budget";

const MAX_CUSTOM_EXPORT_DAYS = 366;
const MAX_DETAILED_EXPORT_ROWS = 50_000;

export function formatNanoUsdDecimal(nanoStr: string): string {
  const negative = nanoStr.startsWith("-");
  const digits = (negative ? nanoStr.slice(1) : nanoStr).replace(/^0+/, "") || "0";
  const padded = digits.padStart(10, "0");
  const whole = padded.slice(0, -9);
  const frac = padded.slice(-9).replace(/0+$/, "");
  const formatted = frac.length > 0 ? `${whole}.${frac}` : `${whole}.00`;
  return negative ? `-${formatted}` : formatted;
}

export function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[\t\r\n ]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function serializeCsv(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
): string {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) lines.push(row.map(escapeCsvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

function resolveDateRange(
  range: { kind: "month"; month: string } | { kind: "custom"; from: string; to: string },
): { startLocal: string; endLocal: string; label: string } {
  if (range.kind === "month") return { ...monthLocalBounds(range.month), label: range.month };
  const fromMs = Date.parse(`${range.from}T00:00:00Z`);
  const toMs = Date.parse(`${range.to}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
    throw new CommandError("invalid", "Start date must be on or before end date.");
  }
  if (Math.floor((toMs - fromMs) / 86_400_000) + 1 > MAX_CUSTOM_EXPORT_DAYS) {
    throw new CommandError(
      "invalid",
      `Custom export range cannot exceed ${MAX_CUSTOM_EXPORT_DAYS} days.`,
    );
  }
  const nextDay = new Date(toMs + 86_400_000).toISOString().slice(0, 10);
  return {
    startLocal: `${range.from} 00:00:00`,
    endLocal: `${nextDay} 00:00:00`,
    label: `${range.from}_to_${range.to}`,
  };
}

type CommonExportDbRow = {
  projectId: string | null;
  projectSlug: string | null;
  projectName: string | null;
  developerKind: "user" | "automated";
  developerId: string | null;
  developerName: string | null;
  developerEmail: string | null;
  provider: string;
  model: string;
  purpose: UsagePurpose;
  steps: number;
  inputTokens: string;
  outputTokens: string;
  cacheReadTokens: string;
  cacheWriteTokens: string;
  knownNanoUsd: string;
  incomplete: boolean;
};

type DetailedExportDbRow = CommonExportDbRow & {
  operationId: string;
  createdAt: Date;
  settledAt: Date | null;
  engine: string;
  priceSource: string | null;
  outcome: string | null;
};

type CsvColumn<T extends Record<string, string | number | boolean | undefined>> = readonly [
  header: string,
  key: keyof T,
];

function formatExportOutput<T extends Record<string, string | number | boolean | undefined>>(
  format: "csv" | "json",
  filename: string,
  meta: {
    timezone: string;
    projectId: string | null;
    granularity: "summary" | "detailed";
    range: unknown;
    anonymized: boolean;
    truncated: boolean;
  },
  records: readonly T[],
  columns: ReadonlyArray<CsvColumn<T>>,
): UsageExportResult {
  if (format === "json") {
    return {
      filename,
      mimeType: "application/json;charset=utf-8",
      content: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          timezone: meta.timezone,
          scope: meta.projectId ? "project" : "installation",
          projectId: meta.projectId,
          granularity: meta.granularity,
          range: meta.range,
          anonymized: meta.anonymized,
          rowCount: records.length,
          truncated: meta.truncated,
          rows: records,
        },
        null,
        2,
      ),
      rowCount: records.length,
      truncated: meta.truncated,
    };
  }
  return {
    filename,
    mimeType: "text/csv;charset=utf-8",
    content: serializeCsv(
      columns.map(([header]) => header),
      records.map((r) => columns.map(([, key]) => r[key] ?? "")),
    ),
    rowCount: records.length,
    truncated: meta.truncated,
  };
}

function commonRecordFields(row: CommonExportDbRow, anonymize: boolean) {
  return {
    projectId: row.projectId ?? "",
    projectSlug: row.projectSlug ?? "",
    projectName: row.projectName ?? "",
    developerKind: row.developerKind,
    developerId: row.developerKind === "automated" ? "automated" : (row.developerId ?? ""),
    ...(anonymize
      ? {}
      : {
          developerName:
            row.developerKind === "automated" ? "Automated / System" : (row.developerName ?? ""),
          developerEmail: row.developerKind === "automated" ? "" : (row.developerEmail ?? ""),
        }),
    provider: row.provider,
    model: row.model,
    purpose: row.purpose,
    steps: row.steps,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    estimatedUsd: formatNanoUsdDecimal(row.knownNanoUsd),
    incompleteEstimate: row.incomplete,
  };
}

export async function exportUsageData(
  database: ReturnType<typeof createDatabase>,
  actorID: string,
  raw: unknown,
): Promise<UsageExportResult> {
  const input = usageExportCommand.parse(raw);
  const [rights, policy] = await Promise.all([
    authorizeUsageScopeIn(database.client, actorID, input.projectID, {
      systemDeniedMessage: "Kabiro usage export requires System management",
    }),
    policyIn(database.client, input.projectID),
  ]);
  const { startLocal, endLocal, label } = resolveDateRange(input.range);
  const anonymize = input.anonymizeDevelopers;
  const scopeSlug = input.projectID ? `project-${input.projectID.slice(0, 8)}` : "installation";
  const filename = `kabiro-usage-${scopeSlug}-${input.granularity}-${label}.${input.format}`;
  const isUserAttributed = database.client`operation.purpose IN ('coding', 'requirements', 'wiki', 'setup') AND operation.user_id IS NOT NULL`;
  const devColumns = anonymize
    ? ([] as const)
    : ([
        ["developer_name", "developerName"],
        ["developer_email", "developerEmail"],
      ] as const);

  if (input.granularity === "summary") {
    const rows = await database.client<CommonExportDbRow[]>`
      WITH ${usagePeriodCte(database.client, startLocal, endLocal, policy.timezone)},
      scoped AS (
        SELECT
          operation.project_id,
          CASE WHEN ${isUserAttributed} THEN 'user' ELSE 'automated' END AS developer_kind,
          CASE WHEN ${isUserAttributed} THEN operation.user_id ELSE NULL END AS developer_id,
          operation.provider, operation.model, operation.purpose, operation.steps,
          operation.input_tokens, operation.output_tokens,
          operation.cache_read_tokens, operation.cache_write_tokens, operation.known_nano_usd,
          ${usageIncompleteExpr(database.client)} AS incomplete
        FROM kabiro.usage_operation operation
        CROSS JOIN period
        WHERE ${usageScopeWhere(database.client, input.projectID, actorID, rights.manager)}
      )
      SELECT
        scoped.project_id AS "projectId", proj.slug AS "projectSlug", proj.name AS "projectName",
        scoped.developer_kind AS "developerKind", scoped.developer_id AS "developerId",
        usr.name AS "developerName", usr.email AS "developerEmail",
        scoped.provider, scoped.model, scoped.purpose,
        coalesce(sum(scoped.steps), 0)::int AS steps,
        coalesce(sum(scoped.input_tokens), 0)::text AS "inputTokens",
        coalesce(sum(scoped.output_tokens), 0)::text AS "outputTokens",
        coalesce(sum(scoped.cache_read_tokens), 0)::text AS "cacheReadTokens",
        coalesce(sum(scoped.cache_write_tokens), 0)::text AS "cacheWriteTokens",
        coalesce(sum(scoped.known_nano_usd), 0)::text AS "knownNanoUsd",
        coalesce(bool_or(scoped.incomplete), false) AS incomplete
      FROM scoped
      LEFT JOIN kabiro.project proj ON proj.id = scoped.project_id
      LEFT JOIN auth."user" usr ON usr.id = scoped.developer_id
      GROUP BY
        scoped.project_id, proj.slug, proj.name,
        scoped.developer_kind, scoped.developer_id, usr.name, usr.email,
        scoped.provider, scoped.model, scoped.purpose
      ORDER BY proj.name NULLS LAST, scoped.developer_kind DESC, usr.name NULLS LAST, scoped.purpose, scoped.provider, scoped.model`;

    const records = rows.map((row) => commonRecordFields(row, anonymize));
    return formatExportOutput(
      input.format,
      filename,
      {
        timezone: policy.timezone,
        projectId: input.projectID,
        granularity: "summary",
        range: input.range,
        anonymized: anonymize,
        truncated: false,
      },
      records,
      [
        ["project_id", "projectId"],
        ["project_slug", "projectSlug"],
        ["project_name", "projectName"],
        ["developer_kind", "developerKind"],
        ["developer_id", "developerId"],
        ...devColumns,
        ["provider", "provider"],
        ["model", "model"],
        ["purpose", "purpose"],
        ["steps", "steps"],
        ["input_tokens", "inputTokens"],
        ["output_tokens", "outputTokens"],
        ["cache_read_tokens", "cacheReadTokens"],
        ["cache_write_tokens", "cacheWriteTokens"],
        ["estimated_usd", "estimatedUsd"],
        ["incomplete_estimate", "incompleteEstimate"],
      ],
    );
  }

  const detailedPlusOne = await database.client<DetailedExportDbRow[]>`
    WITH ${usagePeriodCte(database.client, startLocal, endLocal, policy.timezone)}
    SELECT
      operation.id AS "operationId", operation.created_at AS "createdAt", operation.settled_at AS "settledAt",
      operation.project_id AS "projectId", proj.slug AS "projectSlug", proj.name AS "projectName",
      CASE WHEN ${isUserAttributed} THEN 'user' ELSE 'automated' END AS "developerKind",
      CASE WHEN ${isUserAttributed} THEN operation.user_id ELSE NULL END AS "developerId",
      usr.name AS "developerName", usr.email AS "developerEmail",
      operation.purpose, operation.engine, operation.provider, operation.model,
      operation.rate->>'source' AS "priceSource", operation.steps,
      operation.input_tokens::text AS "inputTokens", operation.output_tokens::text AS "outputTokens",
      operation.cache_read_tokens::text AS "cacheReadTokens", operation.cache_write_tokens::text AS "cacheWriteTokens",
      operation.known_nano_usd::text AS "knownNanoUsd",
      ${usageIncompleteExpr(database.client)} AS incomplete, operation.outcome
    FROM kabiro.usage_operation operation
    CROSS JOIN period
    LEFT JOIN kabiro.project proj ON proj.id = operation.project_id
    LEFT JOIN auth."user" usr
      ON usr.id = CASE WHEN ${isUserAttributed} THEN operation.user_id ELSE NULL END
    WHERE ${usageScopeWhere(database.client, input.projectID, actorID, rights.manager)}
    ORDER BY operation.created_at DESC, operation.id ASC
    LIMIT ${MAX_DETAILED_EXPORT_ROWS + 1}`;

  const truncated = detailedPlusOne.length > MAX_DETAILED_EXPORT_ROWS;
  const detailed = truncated ? detailedPlusOne.slice(0, MAX_DETAILED_EXPORT_ROWS) : detailedPlusOne;
  const records = detailed.map((row) => ({
    operationId: row.operationId,
    createdAt: new Date(row.createdAt).toISOString(),
    settledAt: row.settledAt ? new Date(row.settledAt).toISOString() : "",
    ...commonRecordFields(row, anonymize),
    engine: row.engine,
    priceSource: row.priceSource ?? "unknown",
    outcome: row.outcome ?? "in_progress",
  }));

  return formatExportOutput(
    input.format,
    filename,
    {
      timezone: policy.timezone,
      projectId: input.projectID,
      granularity: "detailed",
      range: input.range,
      anonymized: anonymize,
      truncated,
    },
    records,
    [
      ["operation_id", "operationId"],
      ["created_at", "createdAt"],
      ["settled_at", "settledAt"],
      ["project_id", "projectId"],
      ["project_slug", "projectSlug"],
      ["project_name", "projectName"],
      ["developer_kind", "developerKind"],
      ["developer_id", "developerId"],
      ...devColumns,
      ["purpose", "purpose"],
      ["engine", "engine"],
      ["provider", "provider"],
      ["model", "model"],
      ["price_source", "priceSource"],
      ["steps", "steps"],
      ["input_tokens", "inputTokens"],
      ["output_tokens", "outputTokens"],
      ["cache_read_tokens", "cacheReadTokens"],
      ["cache_write_tokens", "cacheWriteTokens"],
      ["estimated_usd", "estimatedUsd"],
      ["incomplete_estimate", "incompleteEstimate"],
      ["outcome", "outcome"],
    ],
  );
}
