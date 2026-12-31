import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { CandidateReviewResult } from "#domain/review";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import type { ChangeCodeDiff } from "../delivery/contracts";
import { type ChangeGuideDelivery, type CodeChecksDrawerTab, CodeChecksStrip } from "./code-checks";
import {
  type CodeCommentSide,
  CodeDiffFileBlock,
  type PostedCodeComment,
  pushGrouped,
  type ReviewFinding,
} from "./code-diff-file";
import type { useReviewFeedback } from "./feedback-item";
import type { ReviewCriterionItem } from "./panel-state";

export function CodeReviewPanel(props: {
  review: ReturnType<typeof useReviewFeedback>;
  changeID: string;
  headSha?: string | null | undefined;
  readOnly: boolean;
  active?: boolean | undefined;
  delivery?: ChangeGuideDelivery | undefined;
  criteria?: readonly ReviewCriterionItem[] | undefined;
  findings?: CandidateReviewResult["findings"] | undefined;
  activeChecksDrawer?: CodeChecksDrawerTab | null | undefined;
  onToggleChecksDrawer?: ((tab: CodeChecksDrawerTab) => void) | undefined;
  onOpenReview?: (() => void) | undefined;
}) {
  const [activatedFor, setActivatedFor] = createSignal("");
  createChangeEffect(
    () => [props.changeID, props.active !== false] as const,
    ([id, active]) => {
      if (id && active) setActivatedFor(id);
    },
  );
  const diffEnabled = () =>
    Boolean(props.changeID && (props.active !== false || activatedFor() === props.changeID));

  const findingsByPath = createMemo(() => {
    const map = new Map<string, ReviewFinding[]>();
    for (const f of props.findings ?? []) if (f.path) pushGrouped(map, f.path, f);
    return map;
  });

  const diffQuery = createAsyncRead<ChangeCodeDiff, { id: string; sha: string; pr: number }>({
    scope: () =>
      diffEnabled()
        ? {
            id: props.changeID,
            sha: props.headSha ?? "",
            pr: props.delivery?.pullRequestNumber ?? 0,
          }
        : undefined,
    fetch: (s, signal) => {
      const findingPaths = [...untrack(findingsByPath).keys()];
      return rpc.getChangeDiff(
        findingPaths.length ? { id: s.id, paths: findingPaths } : s.id,
        signal,
      );
    },
    fallbackError: t("workspace.codeDiffLoadFailed"),
  });

  const data = diffQuery.data;
  const openFilesKey = createMemo(
    () => `${props.changeID}:${data()?.headSha ?? ""}:${Boolean(data()?.files.length)}`,
  );
  const [loadedPatches, setLoadedPatches] = createSignal<
    Record<string, { patch: string; truncated: boolean }>
  >(() => {
    void openFilesKey();
    return {};
  });
  const [loadingPaths, setLoadingPaths] = createSignal<Set<string>>(() => {
    void openFilesKey();
    return new Set<string>();
  });
  const loadFilePatch = async (filename: string) => {
    const key = openFilesKey();
    if (loadingPaths().has(filename) || loadedPatches()[filename]) return;
    setLoadingPaths((prev) => new Set(prev).add(filename));
    try {
      const res = await rpc.getChangeDiff({ id: props.changeID, paths: [filename] });
      if (openFilesKey() !== key) return;
      const hit = res.files.find((f) => f.filename === filename);
      if (hit)
        setLoadedPatches((prev) => ({
          ...prev,
          [filename]: { patch: hit.patch, truncated: hit.truncated },
        }));
    } catch {
      /* leave collapsed/unloaded; user can reopen to retry */
    } finally {
      if (openFilesKey() === key)
        setLoadingPaths((prev) => {
          const next = new Set(prev);
          next.delete(filename);
          return next;
        });
    }
  };
  const [openFiles, setOpenFiles] = createSignal<Set<string>>(() => {
    void openFilesKey();
    return untrack(() => {
      const files = data()?.files ?? [];
      if (!files.length) return new Set<string>();
      const byPath = findingsByPath();
      const hasFindings = files.some((f) => (byPath.get(f.filename)?.length ?? 0) > 0);
      return new Set(
        files
          .filter((f, i) => (hasFindings ? (byPath.get(f.filename)?.length ?? 0) > 0 : i < 8))
          .map((f) => f.filename),
      );
    });
  });
  const commentsByPath = createMemo(() => {
    const map = new Map<string, PostedCodeComment[]>();
    for (const item of props.review.feedback()) {
      const a = item.annotation;
      if (a?.source === "code")
        pushGrouped(map, a.path, {
          id: item.id,
          filename: a.path,
          line: a.line,
          side: a.side,
          body: item.messages[0]?.body ?? "",
          author: item.author || undefined,
          resolved: item.state === "resolved",
        });
    }
    return map;
  });

  const handleComment = (filename: string, text: string, line?: number, side?: CodeCommentSide) =>
    props.review.createFeedback({
      body: text,
      annotation: {
        source: "code",
        path: filename,
        ...(line !== undefined ? { line } : {}),
        ...(side ? { side } : {}),
      },
    });

  return (
    <section class="code-review-panel grid gap-4" aria-label={t("workspace.codeReviewAria")}>
      <CodeChecksStrip
        delivery={props.delivery}
        criteria={props.criteria}
        diffMeta={data()}
        activeDrawer={props.activeChecksDrawer}
        onToggleDrawer={props.onToggleChecksDrawer}
      />
      <Show
        when={data()}
        fallback={
          diffQuery.error() ? (
            <div class="flex items-center gap-3 py-4" role="alert">
              <p class="m-0 text-xs text-danger">{diffQuery.error()}</p>
              <Button variant="quiet" size="sm" onClick={() => void diffQuery.reload()}>
                {t("common.retry")}
              </Button>
            </div>
          ) : (
            <p class="m-0 py-4 text-xs text-ink-muted" role="status">
              {t("workspace.codeDiffLoading")}
            </p>
          )
        }
      >
        {(diff) => (
          <Show
            when={diff().files.length > 0}
            fallback={<p class="m-0 py-4 text-xs text-ink-muted">{t("workspace.codeDiffEmpty")}</p>}
          >
            <div class="grid min-w-0">
              <For each={diff().files} keyed={(f) => f.filename}>
                {(file) => {
                  const resolvedFile = () => {
                    const f = file();
                    const lazy = loadedPatches()[f.filename];
                    return lazy ? { ...f, ...lazy, patchLoaded: true } : f;
                  };
                  return (
                    <CodeDiffFileBlock
                      file={resolvedFile()}
                      open={openFiles().has(file().filename)}
                      patchLoading={loadingPaths().has(file().filename)}
                      findings={findingsByPath().get(file().filename) ?? []}
                      postedComments={commentsByPath().get(file().filename) ?? []}
                      readOnly={props.readOnly}
                      onToggleOpen={(open) => {
                        setOpenFiles((prev) => {
                          const next = new Set(prev);
                          if (open) next.add(file().filename);
                          else next.delete(file().filename);
                          return next;
                        });
                        if (open && resolvedFile().patchLoaded === false)
                          void loadFilePatch(file().filename);
                      }}
                      onOpenReview={props.onOpenReview}
                      onComment={handleComment}
                    />
                  );
                }}
              </For>
            </div>
          </Show>
        )}
      </Show>
    </section>
  );
}
