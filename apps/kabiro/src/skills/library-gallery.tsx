import { createSignal, For, Show } from "solid-js";
import type {
  SkillLibraryEntry,
  SkillLibraryView,
  SkillScope,
} from "#conversation-domain/skill-library";
import type { SkillRevision } from "#conversation-domain/skills";
import { t } from "../i18n/client";
import {
  SettingsAuthorityBadge,
  SettingsGallerySkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../ui/settings-controls";
import { SettingsDialog } from "../ui/settings-dialog";
import { skillCover, skillSummary } from "./cover";
import { type SkillFilters, skillAvailability } from "./gallery-state";
import { SkillRevisionDetails } from "./revision-details";

export function SkillManageContextBar(props: {
  managing: boolean;
  managementScope: "project" | "system";
  canManageProject: boolean;
  canManageSystem: boolean;
  projectId: string | undefined;
  projectName: string | undefined;
  onExitManage: () => void;
  onEnterManage: (target: "project" | "system") => void;
  onChangeTarget: (target: "project" | "system") => void;
}) {
  const activeValue = (): SkillScope => (props.managing ? props.managementScope : "personal");
  const options = (): SettingsScopeOption<SkillScope>[] => {
    const items: SettingsScopeOption<SkillScope>[] = [
      {
        id: "personal",
        label: t("settingsOps.skillsScopePersonalLabel"),
        hint: t("settingsOps.skillsScopePersonalHint"),
      },
    ];
    if (props.canManageProject && props.projectId) {
      items.push({
        id: "project",
        label: t("settingsOps.scopeProjectNamed", {
          name: props.projectName ?? t("settingsOps.scopeThisProject"),
        }),
        hint: t("settingsOps.scopeProjectHint"),
      });
    }
    if (props.canManageSystem) {
      items.push({
        id: "system",
        label: t("settingsOps.scopeFactory"),
        hint: t("settingsOps.skillsScopeSystemHint"),
      });
    }
    return items;
  };
  const authority = () =>
    activeValue() === "system"
      ? {
          label: t("settingsOps.authorityFactoryLabel"),
          tone: "system" as const,
          detail: t("settingsOps.authorityFactoryDetail"),
        }
      : activeValue() === "project"
        ? {
            label: t("settingsOps.authorityProjectLabel"),
            tone: "project" as const,
            detail: t("settingsOps.authorityProjectDetail", {
              project: props.projectName ?? t("settingsOps.scopeThisProjectLower"),
            }),
          }
        : {
            label: t("settingsOps.authorityPersonalLabel"),
            tone: "personal" as const,
            detail: t("settingsOps.authorityPersonalDetail"),
          };

  return (
    <Show when={options().length > 1}>
      <div class="skill-library-context mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3 [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-center [&>label]:gap-2 [&>p]:text-ink-muted [&>p]:[overflow-wrap:anywhere]">
        <SettingsScopeTabs
          label={t("settingsOps.skillsScopeAria")}
          options={options()}
          value={activeValue()}
          onChange={(next) => {
            if (next === "personal") props.onExitManage();
            else if (!props.managing) props.onEnterManage(next);
            else props.onChangeTarget(next);
          }}
        />
        <SettingsAuthorityBadge
          label={authority().label}
          tone={authority().tone}
          detail={authority().detail}
        />
      </div>
    </Show>
  );
}

export function SkillLibraryGallery(props: {
  hidden: boolean;
  managing: boolean;
  view: SkillLibraryView | undefined;
  entries: SkillLibraryEntry[];
  proposals: SkillLibraryView["proposals"];
  scope: SkillScope;
  roleFilter: SkillFilters["role"];
  selectedId: string | undefined;
  inspected: { proposalId: string; revision: SkillRevision } | undefined;
  busy: boolean;
  onGalleryRef: (element: HTMLDivElement) => void;
  onInspectProposal: (proposalId: string, revisionId: string) => void;
  onAcceptProposal: (proposalId: string) => void;
  onOpenSkill: (id: string) => void;
  onClearFilters: () => void;
}) {
  const [sharedHistoryOpen, setSharedHistoryOpen] = createSignal(false);
  return (
    <div
      class="skill-gallery-scroll min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
      hidden={props.hidden}
      ref={props.onGalleryRef}
    >
      <Show when={props.managing}>
        <section
          class="skill-proposals mb-4 border-b border-line-subtle pb-4 [&>p]:mt-2 [&>p]:text-ink-muted"
          aria-label={t("settingsOps.skillsProposalsAria")}
        >
          <h3>{t("settingsOps.skillsProposalsHeading", { count: props.proposals.length })}</h3>
          <Show when={!props.proposals.length}>
            <p>{t("settingsOps.skillsProposalsEmpty")}</p>
          </Show>
          <For each={props.proposals}>
            {(proposal) => (
              <section
                class="skill-proposal mt-3 grid gap-2 [&_button]:justify-self-start"
                aria-label={proposal.name}
              >
                <h4>{proposal.name}</h4>
                <p>{t("settingsOps.skillsProposalReviewHint")}</p>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.busy}
                  onClick={() => props.onInspectProposal(proposal.id, proposal.revisionId)}
                >
                  {t("settingsOps.skillsInspectProposalBtn")}
                </button>
                <Show when={props.inspected?.proposalId === proposal.id}>
                  <Show when={props.inspected?.revision}>
                    {(revision) => <SkillRevisionDetails revision={revision()} expanded />}
                  </Show>
                </Show>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.busy || props.inspected?.proposalId !== proposal.id}
                  onClick={() => props.onAcceptProposal(proposal.id)}
                >
                  {t("settingsOps.addToSharedLibrary")}
                </button>
              </section>
            )}
          </For>
        </section>
      </Show>
      <Show when={props.view} fallback={<SettingsGallerySkeleton variant="skills" count={8} />}>
        <section
          class="skill-gallery grid grid-cols-4 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-3 @max-[440px]/skill-library:grid-cols-2 @max-[440px]/skill-library:gap-x-4"
          aria-label={t("settingsOps.skillsGalleryAria")}
        >
          <For each={props.entries}>
            {(entry) => {
              const states = () =>
                (["planning", "build"] as const)
                  .filter((item) => props.roleFilter === "all" || item === props.roleFilter)
                  .map((item) => ({
                    role: item,
                    ...skillAvailability(entry, props.view?.choices ?? [], props.scope, item),
                  }))
                  .filter((item) => item.compatible);
              const revision = () => states()[0]?.revision ?? entry.revisions[0];
              return (
                <article class="skill-gallery-card min-w-0" aria-label={revision()?.content.name}>
                  <button
                    id={`skill-open-${entry.id}`}
                    type="button"
                    class="skill-tile group block w-full rounded-none border-0 bg-transparent p-0 text-left text-sm font-normal leading-[var(--leading-body)] shadow-none [overflow-wrap:anywhere]"
                    aria-pressed={props.selectedId === entry.id ? "true" : "false"}
                    onClick={() => props.onOpenSkill(entry.id)}
                  >
                    <img
                      class="skill-cover block aspect-[3/4] h-auto w-full rounded-xs object-cover shadow-[0_5px_12px_color-mix(in_srgb,var(--color-ink)_13%,transparent)]"
                      src={skillCover(entry.id, entry.cover)}
                      width="384"
                      height="512"
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                    <span class="skill-tile-caption mt-2 block">
                      <span class="skill-tile-title block text-md font-semibold leading-[var(--leading-label)] group-hover:text-river-deep group-hover:underline group-hover:underline-offset-[3px]">
                        {revision()?.content.name}
                      </span>
                      <span class="skill-tile-description mt-1 line-clamp-2 text-ink-muted">
                        <Show when={revision()}>
                          {(item) => <>{skillSummary(item().content)}</>}
                        </Show>
                      </span>
                    </span>
                  </button>
                </article>
              );
            }}
          </For>
        </section>
      </Show>
      <Show when={props.view && !props.entries.length}>
        <div class="skill-library-empty grid justify-items-start gap-3 py-6">
          <h3>{t("settingsOps.skillsEmptyTitle")}</h3>
          <p>{t("settingsOps.skillsEmptyBody")}</p>
          <button type="button" class="quiet-button" onClick={props.onClearFilters}>
            {t("settingsOps.clearFilters")}
          </button>
        </div>
      </Show>
      <Show when={props.view?.sharedVersions.length && !props.managing}>
        <section class="settings-section skill-shared-history mt-5">
          <div class="settings-rows">
            <div class="settings-row">
              <div class="settings-row-copy">
                <strong>{t("settingsOps.skillsSharedHistoryTitle")}</strong>
                <small>{t("settingsOps.skillsSharedHistoryDesc")}</small>
              </div>
              <div class="settings-row-control">
                <button
                  type="button"
                  class="quiet-button"
                  onClick={() => setSharedHistoryOpen(true)}
                >
                  {t("settingsOps.skillsViewVersionsBtn", {
                    count: props.view?.sharedVersions.length ?? 0,
                  })}
                </button>
              </div>
            </div>
          </div>
          <SettingsDialog
            open={sharedHistoryOpen()}
            title={t("settingsOps.skillsSharedHistoryTitle")}
            subtitle={t("settingsOps.skillsSharedHistoryDesc")}
            wide
            onClose={() => setSharedHistoryOpen(false)}
            footer={
              <button
                type="button"
                class="primary-button"
                onClick={() => setSharedHistoryOpen(false)}
              >
                {t("common.done")}
              </button>
            }
          >
            <For each={props.view?.sharedVersions}>
              {(revision) => (
                <section>
                  <h4>
                    {revision.content.name} · v{revision.revision}
                  </h4>
                  <SkillRevisionDetails revision={revision} />
                </section>
              )}
            </For>
          </SettingsDialog>
        </section>
      </Show>
    </div>
  );
}
