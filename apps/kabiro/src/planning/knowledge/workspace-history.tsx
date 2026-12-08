import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { withoutRepeatedTitle } from "#domain/knowledge/document-merge";
import { MarkdownReader } from "../editor/markdown-reader";
import { formatDateTime, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { VersionHistory } from "../tickets/version-history";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import type { KnowledgePage, KnowledgePageOutline, KnowledgeRevision } from "./contracts";
import { repositoryLink } from "./source-link";

export function WorkspaceHistoricalRevision(props: {
  revision: KnowledgeRevision;
  selectedPage?: KnowledgePage | undefined;
  pages: KnowledgePageOutline[];
  canDevelop: boolean;
  repositoryURL: string;
  restoring: boolean;
  dirty: boolean;
  restoreError: string;
  leading: JSX.Element;
  onNavigate(href: string): boolean;
  onRestore(revision: KnowledgeRevision): void;
}) {
  return (
    <article
      class="knowledge-document historical-document pt-4! pb-6!"
      aria-label={t("knowledge.wikiSelectedRevision")}
    >
      <header class="knowledge-heading workspace-heading mb-3">
        <div class="knowledge-title-row workspace-heading-title flex min-w-0 items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-6! [&>svg]:flex-none">
          <Icon name={props.selectedPage?.icon ?? "knowledge"} />
          <h2 class="m-0 min-w-0 flex-1 p-0 font-display text-2xl leading-[1.15] font-normal tracking-[var(--tracking-tight)] italic [overflow-wrap:anywhere]">
            {props.revision.title}
          </h2>
        </div>
        <WorkspaceActionBar label={t("knowledge.wikiRevisionActions")} leading={props.leading}>
          <Show
            when={
              props.canDevelop &&
              props.revision.kind === "generated" &&
              props.revision.sourceCommitSha &&
              repositoryLink(props.repositoryURL, props.revision.sourceCommitSha ?? "")
            }
          >
            {(href) => (
              <a class="workspace-action" href={href()} target="_blank" rel="noopener noreferrer">
                {t("knowledge.wikiViewSourceChange")}
              </a>
            )}
          </Show>
          <Show
            when={
              props.revision.kind !== "proposed" &&
              props.revision.id !== props.selectedPage?.currentRevisionId
            }
          >
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              disabled={props.restoring || props.dirty}
              onClick={() => props.onRestore(props.revision)}
            >
              {t("knowledge.wikiRestoreVersion")}
            </button>
          </Show>
        </WorkspaceActionBar>
        <small class="workspace-heading-meta font-sans text-sm leading-[var(--leading-label)] font-normal text-ink-muted">
          {props.revision.kind === "human"
            ? (props.revision.author ?? t("knowledge.wikiHumanEdit"))
            : t("knowledge.wikiAiUpdate")}{" "}
          · {formatDateTime(props.revision.createdAt)}
        </small>
      </header>
      <MarkdownReader
        class="knowledge-article markdown-body w-full p-0 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0"
        label={t("knowledge.wikiHistoricalPage")}
        scopeKey={props.revision.id}
        onNavigate={props.onNavigate}
        wikiPages={props.pages.filter((page) => page.state === "active")}
        value={withoutRepeatedTitle(props.revision.body, props.revision.title)}
      />
      <Show when={props.restoreError}>
        <p role="alert">{props.restoreError}</p>
      </Show>
    </article>
  );
}

export function WorkspaceVersionHistoryPanel(props: {
  revisions: KnowledgeRevision[];
  selectedPage?: KnowledgePage | undefined;
  selectedID?: string | undefined;
  loading: boolean;
  error: string;
  opener?: HTMLButtonElement | undefined;
  onSelect(id: string): void;
  onClose(): void;
}) {
  return (
    <div class="knowledge-version-panel flex min-h-0 flex-col [&>.version-history]:flex-1 max-[761px]:[&>.version-history]:max-h-[min(var(--history-narrow-height),40dvh)] max-[761px]:[&>.version-history]:border-t max-[761px]:[&>.version-history]:border-t-line-subtle max-[761px]:[&>.version-history]:border-l-0! [&>.version-history>header_.icon-button]:aspect-square [&>.version-history>header_.icon-button]:size-[var(--window-control-size)]! [&>.version-history>header_.icon-button]:min-h-0! [&>.version-history>header_.icon-button]:min-w-0! [&>.version-history>header_.icon-button]:rounded-full [&>.version-history>header_.icon-button]:border-0! [&>.version-history>header_.icon-button]:bg-transparent! [&>.version-history>header_.icon-button]:p-0! [&>.version-history>header_.icon-button]:shadow-none! pointer-coarse:[&>.version-history>header_.icon-button]:size-[var(--touch-target)]! [&>.version-history>header_.icon-button_svg]:size-4!">
      <Show when={props.error}>
        <p role="alert">{props.error}</p>
      </Show>
      <VersionHistory
        label={t("knowledge.wikiHistoryPanel")}
        selectedID={props.selectedID}
        loading={props.loading}
        versions={props.revisions.map((revision) => ({
          id: revision.id,
          label:
            revision.id === props.selectedPage?.currentRevisionId
              ? t("knowledge.wikiCurrentVersion")
              : revision.title,
          author:
            revision.kind === "human"
              ? (revision.author ?? t("knowledge.wikiHumanEdit"))
              : t("knowledge.wikiAiAuthor"),
          createdAt: revision.createdAt,
          state:
            revision.kind === "proposed"
              ? t("knowledge.wikiRevisionProposed")
              : revision.kind === "human"
                ? t("knowledge.wikiHumanEdit")
                : t("knowledge.wikiAiUpdate"),
        }))}
        onSelect={props.onSelect}
        onClose={props.onClose}
        opener={props.opener}
      />
    </div>
  );
}
