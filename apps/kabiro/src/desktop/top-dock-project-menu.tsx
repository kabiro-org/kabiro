import { For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { TopDockModel } from "./kabiro-view-models";

function handleProjectMenuKeyDown(
  event: KeyboardEvent & { currentTarget: HTMLElement },
  searchInput: HTMLInputElement | undefined,
): void {
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      "button[data-popover-option]:not(:disabled)",
    ),
  );
  if (!options.length) return;
  if (event.target === searchInput) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      options[0]?.focus({ preventScroll: true });
    }
    return;
  }
  const index = options.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    options[(index + 1) % options.length]?.focus({ preventScroll: true });
    return;
  }
  if (event.key !== "ArrowUp") return;
  event.preventDefault();
  if (index === 0 && searchInput) {
    searchInput.focus({ preventScroll: true });
    return;
  }
  options[(index - 1 + options.length) % options.length]?.focus({ preventScroll: true });
}

export function DockProjectMenu(props: { model: TopDockModel }) {
  let projectSearchInput: HTMLInputElement | undefined;

  return (
    <div class="top-dock-project relative max-w-full min-w-0 max-[640px]:static">
      <Popover
        open={props.model.activeMenu() === "project-menu"}
        onOpenChange={(next) => {
          if (next) {
            if (props.model.activeMenu() !== "project-menu") props.model.toggleMenu("project-menu");
          } else if (props.model.activeMenu() === "project-menu") {
            props.model.closeMenus();
          }
        }}
      >
        <PopoverTrigger
          class="dock-project-trigger group inline-flex h-9 min-h-0 max-w-[min(210px,100%)] items-center gap-1.5 rounded-pill border border-glass-border bg-chrome [background-image:var(--glass-sheen)] px-2.5 text-sm font-semibold text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:border-glass-border-strong hover:bg-chrome-hover data-[active=true]:border-line-accent data-[active=true]:bg-chrome-hover data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] max-[1024px]:max-w-[164px] max-[820px]:max-w-[136px] max-[640px]:h-8 max-[640px]:max-w-[min(104px,28vw)] max-[640px]:gap-1 max-[640px]:px-2 max-[640px]:text-xs [&_svg]:size-3 [&_svg]:flex-none [&_svg]:text-ink-muted [&_svg]:transition-transform [&_svg]:duration-150 [&_svg]:ease-spring aria-expanded:[&_svg]:rotate-180"
          aria-label={t("desktop.openProjectMenu", {
            project: props.model.selectedProject()?.name ?? t("desktop.chooseProject"),
          })}
          data-active={props.model.activeMenu() === "project-menu" ? "true" : "false"}
          data-tip={t("desktop.switchProject")}
        >
          <span class="dock-project-name min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {props.model.selectedProject()?.name ?? t("desktop.chooseProject")}
          </span>
          <Icon name="chevron" />
        </PopoverTrigger>

        <PopoverContent
          class="floating-menu dock-project-menu grid max-h-[calc(100dvh-72px)] w-[min(22rem,calc(100vw-24px))] gap-2"
          id="project-popover"
          align="end"
          sideOffset={8}
          aria-label={t("common.projects")}
          initialFocus={() => projectSearchInput ?? null}
        >
          <section
            class="grid gap-2"
            aria-label={t("common.projects")}
            onKeyDown={(event) => handleProjectMenuKeyDown(event, projectSearchInput)}
          >
            <div class="menu-heading flex items-center justify-between gap-4 border-b border-line-subtle px-1 pt-0.5 pb-2.5">
              <strong class="font-medium">{t("common.projects")}</strong>
              <Show when={props.model.canCreateProject()}>
                <Button
                  class="quiet-button"
                  onClick={() => {
                    props.model.closeMenus();
                    props.model.openCreateProject();
                  }}
                >
                  {t("desktop.createProject")}
                </Button>
              </Show>
            </div>
            <Show when={props.model.projects().length > 6}>
              <div class="project-search pb-1">
                <Input
                  ref={(element) => {
                    projectSearchInput = element;
                  }}
                  type="search"
                  class="h-[2.3rem] rounded-sm px-3 text-sm"
                  data-popover-search
                  aria-label={t("desktop.searchProjects")}
                  placeholder={t("desktop.findProjectPlaceholder")}
                  value={props.model.projectSearchQuery()}
                  onValueChange={(value) => props.model.setProjectSearchQuery(value)}
                />
              </div>
            </Show>
            <div class="project-list grid gap-1">
              <Show when={!props.model.filteredProjects().length}>
                <p
                  class="project-list-empty m-0 p-2 text-sm text-ink-muted [overflow-wrap:anywhere]"
                  role="status"
                >
                  {props.model.projectSearchQuery().trim()
                    ? t("desktop.noProjectMatches", {
                        query: props.model.projectSearchQuery().trim(),
                      })
                    : t("desktop.noProjectsYet")}
                </p>
              </Show>
              <For each={props.model.filteredProjects()} keyed={(project) => project.id}>
                {(project) => (
                  <article
                    class={
                      props.model.selectedProjectID() === project().id
                        ? "project-row selected rounded-popover-item bg-input px-2.5 py-2 transition-colors duration-150 ease-standard hover:bg-accent"
                        : "project-row rounded-popover-item px-2.5 py-2 transition-colors duration-150 ease-standard hover:bg-accent"
                    }
                  >
                    <button
                      type="button"
                      class="project-choice flex w-full items-center justify-between bg-transparent text-left hover:bg-transparent"
                      data-popover-option
                      aria-current={
                        props.model.selectedProjectID() === project().id ? "true" : undefined
                      }
                      onPointerEnter={() => props.model.setPreloadProjectID(project().id)}
                      onFocus={() => props.model.setPreloadProjectID(project().id)}
                      onClick={() => {
                        props.model.closeMenus();
                        props.model.selectProject(project().id);
                      }}
                    >
                      <span class="grid min-w-0 gap-1">
                        <strong class="font-medium">{project().name}</strong>
                        <small class="overflow-hidden text-ellipsis whitespace-nowrap normal-case">
                          {project().slug}
                        </small>
                      </span>
                      <Show when={props.model.selectedProjectID() === project().id}>
                        <span class="selection-dot block size-[0.35rem] rounded-full bg-river shadow-selection-ring" />
                      </Show>
                    </button>
                  </article>
                )}
              </For>
            </div>
          </section>
        </PopoverContent>
      </Popover>
    </div>
  );
}
