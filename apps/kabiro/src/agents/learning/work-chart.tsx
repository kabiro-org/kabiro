import { createSignal, For, Show } from "solid-js";
import {
  type LearningDay,
  type LearningView,
  learningBatchSize,
  maxCalibrationGrades,
} from "#domain/learning";
import {
  formatCurrency,
  formatDate,
  formatDateTime,
  formatNumber,
  formatPlural,
  t,
} from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsDialog } from "../../app/ui/settings-dialog";

export const money = (nano: string | number) =>
  formatCurrency(Number(nano) / 1e9, "USD", {
    maximumFractionDigits: Number(nano) < 1e9 ? 4 : 2,
  });

const date = (value: string) =>
  formatDate(`${value}T12:00:00Z`, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

type Metric = "outcomes" | "quality" | "cost" | "elapsed";

const METRICS: readonly Metric[] = ["outcomes", "quality", "cost", "elapsed"];

const metricLabel = (metric: Metric): string => {
  switch (metric) {
    case "outcomes":
      return t("knowledge.learningMetricOutcomes");
    case "quality":
      return t("knowledge.learningMetricQuality");
    case "cost":
      return t("knowledge.learningMetricCost");
    case "elapsed":
      return t("knowledge.learningMetricElapsed");
  }
};

export const sum = (
  days: LearningDay[],
  key:
    | "operations"
    | "reviewed"
    | "supported"
    | "problems"
    | "avoidable"
    | "reworkKnown"
    | "selected"
    | "observed",
) => days.reduce((total, day) => total + day[key], 0);

export const waitingDate = (value: string) =>
  formatDateTime(value, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });

const duration = (seconds: number) =>
  seconds >= 60
    ? t("knowledge.learningDurationMin", { value: formatNumber(Math.round(seconds / 60)) })
    : t("knowledge.learningDurationSec", { value: formatNumber(Math.round(seconds)) });

const CHART_PART_CLASSES = [
  "fill-river-deep bg-river-deep",
  "fill-danger bg-danger",
  "fill-wheat bg-wheat",
] as const;

export function WorkChart(props: { days: LearningDay[] }) {
  let plot: HTMLDivElement | undefined;
  const [chartWidth, setChartWidth] = createSignal(760);
  const [tableOpen, setTableOpen] = createSignal(false);
  createChangeEffect(
    () => props.days,
    () => {
      let disposed = false;
      let observer: ResizeObserver | undefined;
      // Refs are assigned by rendering, after the component's first effect
      // source is evaluated. Observe the mounted plot, not an undefined ref.
      queueMicrotask(() => {
        if (disposed || !plot) return;
        observer = new ResizeObserver(([entry]) => {
          if (entry) setChartWidth(Math.max(300, Math.round(entry.contentRect.width)));
        });
        observer.observe(plot);
      });
      return () => {
        disposed = true;
        observer?.disconnect();
      };
    },
  );
  const plotWidth = () => chartWidth() - 68;
  const [metric, setMetric] = createSignal<Metric>("outcomes");
  const [selected, setSelected] = createSignal<number>();
  const values = (day: LearningDay) => {
    switch (metric()) {
      case "cost":
        return [Number(day.knownNanoUSD) / 1e9];
      case "elapsed":
        return [day.elapsedSeconds ?? 0];
      case "quality":
        return [day.supported, day.problems, day.reviewed - day.supported - day.problems];
      default:
        return [day.completed, day.failed, day.unknown];
    }
  };
  const max = () =>
    Math.max(
      metric() === "cost" ? 0.01 : 1,
      ...props.days.map((day) => values(day).reduce((a, b) => a + b, 0)),
    );
  const axis = (value: number) =>
    metric() === "cost"
      ? money(value * 1e9)
      : metric() === "elapsed"
        ? duration(value)
        : formatNumber(value, { maximumFractionDigits: 1 });
  const description = (day: LearningDay) => {
    const formattedDate = date(day.date);
    if (metric() === "cost") {
      return day.incomplete
        ? t("knowledge.learningChartDayCostIncomplete", {
            date: formattedDate,
            cost: money(day.knownNanoUSD),
          })
        : t("knowledge.learningChartDayCost", {
            date: formattedDate,
            cost: money(day.knownNanoUSD),
          });
    }
    if (metric() === "elapsed") {
      return day.elapsedSeconds === null
        ? t("knowledge.learningChartDayNoOps", { date: formattedDate })
        : t("knowledge.learningChartDayElapsed", {
            date: formattedDate,
            duration: duration(day.elapsedSeconds),
          });
    }
    if (metric() === "quality") {
      return t("knowledge.learningChartDayQuality", {
        date: formattedDate,
        supported: formatNumber(day.supported),
        problems: formatNumber(day.problems),
        unknown: formatNumber(day.reviewed - day.supported - day.problems),
        reviewed: formatNumber(day.reviewed),
      });
    }
    return t("knowledge.learningChartDayOutcomes", {
      date: formattedDate,
      completed: formatNumber(day.completed),
      failed: formatNumber(day.failed),
      unknown: formatNumber(day.unknown),
      operations: formatNumber(day.operations),
    });
  };
  const selectedDescription = () => {
    const index = selected();
    const day = index === undefined ? undefined : props.days[index];
    return day ? description(day) : undefined;
  };
  const legend = () =>
    metric() === "quality"
      ? [
          t("knowledge.learningSupported"),
          t("knowledge.learningProblem"),
          t("knowledge.learningInsufficientEvidence"),
        ]
      : metric() === "outcomes"
        ? [
            t("knowledge.learningCompleted"),
            t("knowledge.learningFailedInterrupted"),
            t("knowledge.learningUnknown"),
          ]
        : metric() === "cost"
          ? [t("knowledge.learningKnownEstimate")]
          : [t("knowledge.learningMedianElapsed")];
  return (
    <section
      class="work-chart border-y border-line-subtle py-3"
      aria-label={t("knowledge.learningWorkTrends")}
    >
      <div class="work-chart-toolbar flex flex-wrap items-start justify-between gap-3 max-[760px]:grid max-[760px]:justify-stretch">
        <div class="settings-scope-picker">
          <span class="text-sm font-medium">{t("knowledge.learningMetric")}</span>
          <ChoiceSelect
            aria-label={t("knowledge.learningChartMetric")}
            value={metric()}
            options={METRICS.map((key) => ({ value: key, label: metricLabel(key) }))}
            onChange={(value) => {
              setMetric(value as Metric);
              setSelected(undefined);
            }}
          />
        </div>
        <div class="settings-section-actions">
          <span class="work-period py-2 text-xs text-ink-muted">
            {t("knowledge.learningPeriod28Days")}
          </span>
          <button type="button" class="quiet-button" onClick={() => setTableOpen(true)}>
            {t("knowledge.learningViewDailyData")}
          </button>
        </div>
      </div>
      <div class="work-chart-plot mt-3 w-full" ref={plot}>
        {/* biome-ignore lint/a11y/useSemanticElements: SVG data marks need an accessible group; an HTML fieldset cannot replace the plot. */}
        <svg
          class="block h-[230px]! min-h-[180px] w-full! overflow-visible fill-none! stroke-none! [stroke-width:0]! max-[760px]:min-h-[140px]"
          viewBox={`0 0 ${chartWidth()} 230`}
          role="group"
          aria-label={t("knowledge.learningMetricByDay", { metric: metricLabel(metric()) })}
        >
          <For each={[0, 0.5, 1]}>
            {(fraction) => (
              <g class="work-chart-axis [&_line]:stroke-line-subtle! [&_line]:[stroke-width:1]! [&_text]:fill-ink-muted [&_text]:font-sans [&_text]:text-[12px] [&_text]:tabular-nums">
                <line
                  x1="56"
                  x2={chartWidth() - 12}
                  y1={190 - fraction * 160}
                  y2={190 - fraction * 160}
                />
                <text x="46" y={194 - fraction * 160} text-anchor="end">
                  {axis(max() * fraction)}
                </text>
              </g>
            )}
          </For>
          <For each={props.days}>
            {(day, index) => {
              const x = () => 60 + (index() * plotWidth()) / Math.max(1, props.days.length);
              const width = () =>
                plotWidth() / Math.max(1, props.days.length) - (chartWidth() < 500 ? 2 : 5);
              return (
                // biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: Focusable data images expose the same reading on focus as on hover; they do not perform a button action.
                <g
                  class="work-chart-day group focus:outline-2 focus:outline-offset-[3px] focus:outline-focus"
                  role="img"
                  tabindex="0"
                  aria-label={description(day)}
                  onPointerEnter={() => setSelected(index())}
                  onFocus={() => setSelected(index())}
                  onBlur={() => setSelected(undefined)}
                  onPointerLeave={() => setSelected(undefined)}
                >
                  <rect
                    class="work-chart-hit fill-transparent group-hover:fill-accent group-focus:fill-accent"
                    x={x() - 2}
                    y="22"
                    width={width() + 4}
                    height="174"
                    rx="2"
                  />
                  <For each={values(day)}>
                    {(value, part) => (
                      <rect
                        class={`work-chart-bar work-chart-part-${part()} ${CHART_PART_CLASSES[part()] ?? ""}`}
                        data-metric={metric()}
                        x={x()}
                        width={Math.max(1, width())}
                        y={
                          190 -
                          (values(day)
                            .slice(0, part() + 1)
                            .reduce((a, b) => a + b, 0) /
                            max()) *
                            160
                        }
                        height={(value / max()) * 160}
                        rx="1"
                      >
                        <title>{description(day)}</title>
                      </rect>
                    )}
                  </For>
                  <Show when={metric() === "cost" && day.incomplete}>
                    <line
                      class="work-chart-gap stroke-warning! [stroke-dasharray:2_2] [stroke-width:3]!"
                      x1={x()}
                      x2={x() + width()}
                      y1="24"
                      y2="24"
                    />
                  </Show>
                </g>
              );
            }}
          </For>
          <For each={[0, Math.floor((props.days.length - 1) / 2), props.days.length - 1]}>
            {(index) => (
              <text
                class="work-chart-date fill-ink-muted font-sans text-[12px] tabular-nums"
                x={
                  index === props.days.length - 1
                    ? chartWidth() - 12
                    : 62 + (index * plotWidth()) / Math.max(1, props.days.length)
                }
                y="216"
                text-anchor={
                  index === props.days.length - 1 ? "end" : index === 0 ? "start" : "middle"
                }
              >
                {props.days[index] ? date(props.days[index].date) : ""}
              </text>
            )}
          </For>
        </svg>
      </div>
      <div class="work-chart-legend flex flex-wrap gap-x-4 gap-y-2 text-xs [&>span]:flex [&>span]:items-center [&>span]:gap-2">
        <For each={legend()}>
          {(label, index) => (
            <span>
              <i
                class={`work-chart-key work-chart-part-${index()} inline-block size-[9px] rounded-[2px] ${CHART_PART_CLASSES[index()] ?? ""}`}
              />
              {label}
            </span>
          )}
        </For>
        <Show when={metric() === "cost" && props.days.some((day) => day.incomplete)}>
          <span>
            <i class="work-chart-key-incomplete w-3 border-t-[3px] border-dashed border-warning" />
            {t("knowledge.learningIncompleteCost")}
          </span>
        </Show>
      </div>
      <p
        class="work-chart-reading my-2 min-h-[2.8em] leading-[var(--leading-body)] text-ink-muted max-[760px]:min-h-[4em]"
        aria-live="polite"
      >
        {selectedDescription() ??
          (metric() === "quality"
            ? t("knowledge.learningChartHintQuality")
            : metric() === "elapsed"
              ? t("knowledge.learningChartHintElapsed")
              : metric() === "cost"
                ? t("knowledge.learningChartHintCost")
                : t("knowledge.learningChartHintOutcomes"))}
      </p>
      <SettingsDialog
        open={tableOpen()}
        title={t("knowledge.learningDailyData")}
        subtitle={t("knowledge.learningDailyDataSubtitle")}
        wide
        onClose={() => setTableOpen(false)}
        footer={
          <button type="button" class="primary-button" onClick={() => setTableOpen(false)}>
            {t("common.done")}
          </button>
        }
      >
        <section
          class="work-data-scroll mt-3 overflow-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus [&_caption]:mb-3 [&_caption]:text-left [&_caption]:text-ink-muted [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs [&_table]:tabular-nums [&_tbody_th]:whitespace-nowrap [&_td]:border-b [&_td]:border-line-subtle [&_td]:p-2 [&_td]:text-left [&_th]:border-b [&_th]:border-line-subtle [&_th]:p-2 [&_th]:text-left"
          aria-label={t("knowledge.learningDailyData")}
          tabindex="0"
        >
          <table>
            <thead>
              <tr>
                <th>{t("knowledge.learningColDate")}</th>
                <th>{t("knowledge.learningColOperations")}</th>
                <th>{t("knowledge.learningColReviewed")}</th>
                <th>{t("knowledge.learningColSupportedProblems")}</th>
                <th>{t("knowledge.learningColAvoidableRework")}</th>
                <th>{t("knowledge.learningColKnownCost")}</th>
                <th>{t("knowledge.learningColElapsedMedian")}</th>
              </tr>
            </thead>
            <tbody>
              <For each={props.days}>
                {(day) => (
                  <tr>
                    <th scope="row">{date(day.date)}</th>
                    <td>{formatNumber(day.operations)}</td>
                    <td>{formatNumber(day.reviewed)}</td>
                    <td>
                      {day.reviewed
                        ? `${formatNumber(day.supported)} / ${formatNumber(day.problems)}`
                        : t("knowledge.learningUnknown")}
                    </td>
                    <td>
                      {day.reworkKnown
                        ? t("knowledge.learningReworkKnownRatio", {
                            avoidable: formatNumber(day.avoidable),
                            known: formatNumber(day.reworkKnown),
                          })
                        : t("knowledge.learningUnknown")}
                    </td>
                    <td>
                      {money(day.knownNanoUSD)}
                      {day.incomplete ? ` ${t("knowledge.learningPlusUnknown")}` : ""}
                    </td>
                    <td>
                      {day.elapsedSeconds === null
                        ? t("knowledge.learningNoObservation")
                        : duration(day.elapsedSeconds)}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>
      </SettingsDialog>
    </section>
  );
}

export type LearningReviewNow = (request: { developerOnly: boolean; cases: number }) => void;

export function ReviewNow(props: {
  view: LearningView;
  busy?: boolean | undefined;
  onReviewNow?: LearningReviewNow | undefined;
}) {
  const [confirming, setConfirming] = createSignal(false);
  const cases = () => Math.min(props.view.waiting, learningBatchSize);
  const calibration = () => props.view.calibration.state;
  const calls = () =>
    calibration() === "passed"
      ? t("knowledge.learningReviewCallsPassed")
      : calibration() === "running"
        ? t("knowledge.learningReviewCallsRunning")
        : t("knowledge.learningReviewCallsDefault", { max: maxCalibrationGrades });
  const blocked = () => calibration() === "closed" || calibration() === "unconfirmed";
  return (
    <Show
      when={!props.view.reviewRunning && !props.view.reviewRequestedAt}
      fallback={
        <p
          class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
          role="status"
          data-review-state
        >
          {props.view.reviewRunning
            ? t("knowledge.learningReviewRunning")
            : t("knowledge.learningReviewRequestedStatus", {
                clock: `${waitingDate(props.view.reviewRequestedAt ?? "")} UTC`,
              })}
        </p>
      }
    >
      <Show
        when={confirming()}
        fallback={
          <div class="control-actions work-review-now-actions my-2 justify-start">
            <button
              type="button"
              class="quiet-button"
              data-review-now
              disabled={props.busy || blocked()}
              onClick={() => setConfirming(true)}
            >
              {t("knowledge.learningReviewNow")}
            </button>
          </div>
        }
      >
        <fieldset
          class="work-review-now my-3 grid min-w-0 max-w-[72ch] gap-2 border-0 border-t border-line-subtle px-0 pt-3 pb-0"
          aria-label={t("knowledge.learningConfirmReviewNowAria")}
        >
          <p
            class="work-note m-0 max-w-[72ch] text-xs leading-[var(--leading-body)] text-ink-muted"
            data-review-now-confirmation
          >
            {formatPlural(
              cases(),
              {
                one: "knowledge.learningReviewNowConfirmOne",
                other: "knowledge.learningReviewNowConfirmOther",
              },
              { count: formatNumber(cases()), calls: calls() },
            )}
          </p>
          <div class="control-actions">
            <button
              type="button"
              class="quiet-button"
              disabled={props.busy}
              onClick={() => setConfirming(false)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              data-review-now-confirm
              disabled={props.busy}
              onClick={() => {
                setConfirming(false);
                props.onReviewNow?.({
                  developerOnly: props.view.waitingDeveloperOnly,
                  cases: cases(),
                });
              }}
            >
              {t("knowledge.learningStartPaidReview")}
            </button>
          </div>
        </fieldset>
      </Show>
    </Show>
  );
}
