import { t } from "../../app/i18n/client";
import type { KnowledgeGeneration } from "./contracts";

export function wikiElapsed(milliseconds: number) {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  if (minutes < 1) return t("knowledge.wikiElapsedUnderMinute");
  return minutes === 1
    ? t("knowledge.wikiElapsedOneMinute")
    : t("knowledge.wikiElapsedMinutes", { count: minutes });
}

// Describes only what Kabiro has recorded. Elapsed time is measured by the viewer.
export function wikiGenerationProgress(
  generation: Pick<KnowledgeGeneration, "state" | "pageCount" | "progress">,
  elapsedMilliseconds?: number,
) {
  const published = generation.pageCount ?? 0;
  const progress = generation.progress;
  const parts: string[] = [];
  if (generation.state === "pending") parts.push(t("knowledge.wikiProgressQueued"));
  else if (progress?.phase === "planning") parts.push(t("knowledge.wikiProgressPlanning"));
  else if (progress?.phase === "writing" && progress.topicsTotal > 0) {
    const position = Math.min(progress.topicsDone + 1, progress.topicsTotal);
    parts.push(
      t("knowledge.wikiProgressWriting", {
        position,
        total: progress.topicsTotal,
        topicSuffix: progress.currentTopic ? `: ${progress.currentTopic}` : "",
      }),
    );
  } else if (progress?.phase === "publishing")
    parts.push(
      progress.topicsTotal > 0
        ? t("knowledge.wikiProgressPublishingTopic", {
            position: Math.min(progress.topicsDone + 1, progress.topicsTotal),
            total: progress.topicsTotal,
          })
        : t("knowledge.wikiProgressPublishing"),
    );
  else if (progress?.phase === "done") parts.push(t("knowledge.wikiProgressFinishing"));
  else if (published === 0) parts.push(t("knowledge.wikiProgressReading"));
  else parts.push(t("knowledge.wikiProgressRemaining"));
  if (generation.state === "running" && published > 0)
    parts.push(
      published === 1
        ? t("knowledge.wikiProgressPagesOne")
        : t("knowledge.wikiProgressPagesOther", { count: published }),
    );
  if (generation.state === "running" && elapsedMilliseconds !== undefined)
    parts.push(
      t("knowledge.wikiProgressRunningFor", { elapsed: wikiElapsed(elapsedMilliseconds) }),
    );
  parts.push(t("knowledge.wikiProgressEstimate"));
  return parts.join(" ");
}
