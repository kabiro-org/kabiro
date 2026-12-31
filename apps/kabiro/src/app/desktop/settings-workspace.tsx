import type { JSX } from "@solidjs/web";
import { useNavigate } from "@tanstack/solid-router";
import { createMemo, For, Show } from "solid-js";
import { type TranslationKey, t } from "../i18n/client";
import type { SettingsRouteCategory, SettingsRouteScope } from "../navigation/params";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { SettingsCardSkeleton } from "../ui/settings-controls";
import { createWorkspaceNavigation, WorkspaceNavigationToggle } from "../ui/workspace-navigation";
import { useDesktopShell } from "./desktop-space-state";

type Scope = SettingsRouteScope;
type Category = SettingsRouteCategory;

const PANELS = {
  repositories: definePanel(
    async () =>
      (await import("../../integrations/repository-mirrors/settings")).RepositoryMirrorSettings,
  ),
  models: definePanel(async () => (await import("../../agents/models/settings")).ModelSettings),
  skills: definePanel(async () => (await import("../../agents/skills/library")).SkillLibrary),
  mcp: definePanel(async () => (await import("../../integrations/mcp/library")).MCPLibrary),
  monitoring: definePanel(
    async () => (await import("../../integrations/monitoring/settings")).MonitoringSettings,
  ),
  security: definePanel(
    async () => (await import("../../platform/access/security-settings")).SecuritySettings,
  ),
  usage: definePanel(async () => (await import("../../platform/usage/settings")).UsageSettings),
  limits: definePanel(
    async () => (await import("../../platform/usage/settings")).LimitsPoliciesSettings,
  ),
  environment: definePanel(
    async () => (await import("../../coding/environments/settings")).EnvironmentSettings,
  ),
  people: definePanel(async () => (await import("../../platform/access/settings")).AccessSettings),
};
const HOST_PANELS = new Set<Category>(["models", "skills", "mcp", "monitoring"]);
const STATIC_LABELS: Partial<Record<Category, TranslationKey>> = {
  repositories: "common.repositoryMirrors",
  models: "settingsCore.navModels",
  skills: "common.skills",
  mcp: "mcpLibrary.title",
  monitoring: "common.inputsAndPublishing",
  environment: "settingsCore.navEnvironments",
};

export function SettingsWorkspace(p: {
  projectId?: string | undefined;
  scope?: Scope | undefined;
  category?: Category | undefined;
}) {
  const s = useDesktopShell();
  const navigate = useNavigate();
  const active = () => s.windowState.desktopSpace() === "settings";
  const sysMgr = () => s.bootstrap.session.systemManager;
  const project = createMemo(() => {
    const f = p.projectId
      ? s.planning.projects()?.find((proj) => proj.id === p.projectId)
      : undefined;
    return f ? { id: f.id, name: f.name } : undefined;
  });
  const projMgr = () => s.permissions.canManageSettingsProject(project()?.id);
  const dev = () => s.permissions.canDevelopSettingsProject(project()?.id);
  const canManage = () => projMgr() || sysMgr();
  const canSeeModels = () => sysMgr() || (Boolean(project()) && (dev() || projMgr()));

  let root: HTMLElement | undefined;
  let sidebar: HTMLElement | undefined;
  const navigation = createWorkspaceNavigation({
    root: () => root,
    panel: () => sidebar,
    breakpoint: 760,
    active,
  });
  const selection = createMemo<{ scope: Scope; category: Category }>(() => {
    if (p.category) {
      const scope: Scope =
        p.scope ?? (canSeeModels() ? (sysMgr() ? "system" : "project") : "personal");
      return { scope, category: p.category };
    }
    return canSeeModels()
      ? { scope: sysMgr() ? "system" : "project", category: "models" }
      : { scope: "personal", category: "security" };
  });
  const selectCategory = (scope: Scope, category: Category) => {
    const pid = p.projectId;
    void navigate(
      pid
        ? {
            to: "/projects/$projectId/settings",
            params: { projectId: pid },
            search: (prev) => ({ ...(prev as Record<string, unknown>), scope, category }),
          }
        : {
            to: "/settings",
            search: (prev) => ({ ...(prev as Record<string, unknown>), scope, category }),
          },
    );
  };
  const category = () => selection().category;
  const navSelection = selection;
  const isLibrary = () => category() === "skills" || category() === "mcp";

  const labelKey = (value: Category, scope: Scope): TranslationKey => {
    switch (value) {
      case "security":
        return scope === "system"
          ? "settingsCore.navCompanySignIn"
          : "settingsCore.navProfileSecurity";
      case "people":
        return scope === "system" ? "settingsCore.navAccounts" : "settingsCore.navMembers";
      case "usage":
        return canManage() ? "settingsCore.navUsage" : "settingsCore.navMyUsage";
      case "limits":
        return "settingsCore.navLimitsPolicies";
      default:
        return STATIC_LABELS[value] ?? "common.settings";
    }
  };
  const label = (value: Category, scope: Scope = selection().scope) => t(labelKey(value, scope));

  const navTitle = () => (
    <h2
      class="settings-navigation-title m-0 hidden text-xl font-semibold tracking-[var(--tracking-tight)] text-ink @max-[760px]/workspace:block"
      aria-label={label(navSelection().category, navSelection().scope)}
    >
      <WorkspaceNavigationToggle
        navigation={navigation}
        label={t("settingsCore.chooseSettingsPage")}
        title={label(navSelection().category, navSelection().scope)}
      />
    </h2>
  );

  const renderPanel = (id: Category): JSX.Element | undefined => {
    switch (id) {
      case "repositories":
        return (
          <Show when={sysMgr()}>
            <PANELS.repositories active projectID={project()?.id} />
          </Show>
        );
      case "models":
        return (
          <Show when={canSeeModels()}>
            <PANELS.models
              active
              project={project()}
              systemManager={sysMgr()}
              projectManager={canManage()}
              developer={dev()}
              scope={selection().scope}
              onScopeChange={(scope) => selectCategory(scope, "models")}
              onModelsChanged={s.refreshModelAvailability}
            />
          </Show>
        );
      case "skills":
        return (
          <PANELS.skills
            navigation={navTitle()}
            projectId={project()?.id}
            projectName={project()?.name}
            active
          />
        );
      case "mcp":
        return (
          <PANELS.mcp
            navigation={navTitle()}
            projectId={project()?.id}
            projectName={project()?.name}
            active
          />
        );
      case "monitoring":
        return <PANELS.monitoring navigation={navTitle()} active project={project()} />;
      case "security":
        return (
          <PANELS.security
            company={selection().scope === "system"}
            identity={s.bootstrap.identity}
            profile={s.userProfile()}
            onProfileSaved={s.setUserProfile}
          />
        );
      case "usage":
        return (
          <Show when={project() || sysMgr()}>
            <PANELS.usage
              active
              project={project()}
              systemManager={sysMgr()}
              canDevelop={dev()}
              scope={selection().scope}
              onScopeChange={(scope) => selectCategory(scope, "usage")}
            />
          </Show>
        );
      case "limits":
        return (
          <Show when={(project() || sysMgr()) && canManage()}>
            <PANELS.limits
              active
              project={project()}
              systemManager={sysMgr()}
              scope={selection().scope}
              onScopeChange={(scope) => selectCategory(scope, "limits")}
            />
          </Show>
        );
      case "environment":
        return (
          <Show when={dev() || canManage() ? project() : undefined}>
            {(proj) => <PANELS.environment projectID={proj().id} navigation={navTitle()} />}
          </Show>
        );
      case "people":
        return (
          <Show when={canManage()}>
            <PANELS.people
              userID={s.bootstrap.session.user.id}
              companySignIn={s.bootstrap.identity.companySignIn}
              project={selection().scope === "project" ? project() : undefined}
              systemManager={sysMgr()}
              onProjectDeleted={() => {
                void s.planning.projectsQuery.reload();
                void navigate({ to: "/" });
              }}
            />
          </Show>
        );
    }
  };

  const groups = () => {
    const proj = project();
    return [
      ...(proj
        ? [
            {
              id: "project",
              scope: "project" as const,
              label: t("common.projectNamed", { name: proj.name }),
              categories: [
                ...(dev() || canManage() ? ["environment"] : []),
                "monitoring",
                ...(canManage() ? ["people"] : []),
              ] as Category[],
            },
          ]
        : []),
      {
        id: "ai-tools",
        scope: (proj ? "project" : sysMgr() ? "system" : "personal") as Scope,
        label: t("settingsCore.navGroupAiAgents"),
        categories: [
          ...(canSeeModels() ? ["models"] : []),
          "skills",
          "mcp",
          ...(proj || sysMgr() ? ["usage"] : []),
          ...((proj || sysMgr()) && canManage() ? ["limits"] : []),
        ] as Category[],
      },
      {
        id: "account",
        scope: "personal" as const,
        label: t("common.account"),
        categories: ["security"] as Category[],
      },
      ...(sysMgr()
        ? [
            {
              id: "system",
              scope: "system" as const,
              label: t("settingsCore.navGroupAdministration"),
              categories: ["people", "security", "repositories"] as Category[],
            },
          ]
        : []),
    ];
  };

  const scopeCaption = () => {
    const cur = selection();
    return ["skills", "mcp", "models", "usage", "limits"].includes(cur.category)
      ? ""
      : cur.scope === "system"
        ? t("settingsCore.navGroupAdministration")
        : cur.scope === "personal"
          ? t("settingsCore.scopePersonalAccount")
          : (project()?.name ?? "");
  };

  return (
    <section
      ref={root}
      class="settings-workspace workspace-navigation-container min-h-full bg-transparent"
      aria-label={t("common.settings")}
    >
      <div class="settings-layout [--settings-canvas-max:52rem] [--settings-gallery-max:76rem] [--settings-canvas-inline:calc(var(--space-6)+var(--space-1))] grid h-full min-h-0 grid-cols-[var(--history-panel-width)_minmax(0,1fr)] overflow-hidden @max-[760px]/workspace:[--settings-canvas-inline:var(--space-4)] @max-[760px]/workspace:grid-cols-[minmax(0,1fr)]">
        <nav
          ref={sidebar}
          class="settings-sidebar min-h-0 overflow-y-auto border-r border-line-subtle bg-subpane px-3 py-4 @max-[760px]/workspace:absolute @max-[760px]/workspace:top-[var(--navigation-menu-top,var(--space-12))] @max-[760px]/workspace:left-[var(--navigation-menu-left,var(--space-3))] @max-[760px]/workspace:z-[var(--layer-menu)] @max-[760px]/workspace:hidden @max-[760px]/workspace:max-h-[var(--navigation-menu-height,calc(100%-var(--space-12)))] @max-[760px]/workspace:w-[min(20rem,calc(100%-var(--space-4)))] @max-[760px]/workspace:min-w-0 @max-[760px]/workspace:overflow-auto @max-[760px]/workspace:overscroll-contain @max-[760px]/workspace:rounded-[var(--popover-radius)] @max-[760px]/workspace:border @max-[760px]/workspace:border-glass-border @max-[760px]/workspace:bg-popover @max-[760px]/workspace:[background-image:var(--glass-sheen)] @max-[760px]/workspace:p-3 @max-[760px]/workspace:shadow-float @max-[760px]/workspace:[backdrop-filter:var(--backdrop-popover)] @max-[760px]/workspace:data-[navigation-open=true]:block"
          id={navigation.id}
          data-navigation-open={navigation.open() ? "true" : "false"}
          aria-label={t("settingsCore.settingsNavigationAria")}
        >
          <h2 class="sr-only @max-[760px]/workspace:hidden">{t("common.settings")}</h2>
          <div class="settings-navigation-groups">
            <For each={groups()} keyed={(g) => g.id}>
              {(group) => (
                <section
                  class={
                    group().id === "system"
                      ? "settings-admin-group mb-5 grid gap-0.5 border-t border-line-subtle pt-4 last:mb-0"
                      : "mb-5 grid gap-0.5 last:mb-0"
                  }
                  data-settings-scope={group().id}
                >
                  <h3 class="m-0 mb-1.5 px-2 text-xs font-semibold tracking-[var(--tracking-wide)] text-ink-faint uppercase [overflow-wrap:anywhere]">
                    {group().label}
                  </h3>
                  <For each={group().categories} keyed={(v) => v}>
                    {(value) => {
                      const isActive = () => {
                        const cur = navSelection();
                        return (
                          cur.category === value() &&
                          (value() !== "people" && value() !== "security"
                            ? true
                            : cur.scope === group().scope)
                        );
                      };
                      return (
                        <button
                          type="button"
                          class="min-h-[var(--control-height)] w-full scroll-my-1 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted shadow-none transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-row-hover [&:hover:not([aria-current='page'])]:text-ink max-[760px]:min-h-11 pointer-coarse:min-h-[var(--touch-target)]"
                          aria-current={isActive() ? "page" : undefined}
                          onClick={() => {
                            selectCategory(group().scope, value());
                            navigation.close(true);
                          }}
                        >
                          {label(value(), group().scope)}
                        </button>
                      );
                    }}
                  </For>
                </section>
              )}
            </For>
          </div>
        </nav>
        <div
          class="settings-content min-h-0 min-w-0 overflow-auto overscroll-contain [scrollbar-gutter:stable]"
          data-skills={isLibrary() ? "true" : "false"}
        >
          {category() !== "environment" && (
            <header
              class="settings-content-heading mx-auto flex w-full max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] flex-wrap items-baseline gap-x-3 gap-y-1 px-[var(--settings-canvas-inline)] pt-6 pb-2 data-[library=true]:hidden @max-[760px]/workspace:flex @max-[760px]/workspace:min-h-12 @max-[760px]/workspace:items-center @max-[760px]/workspace:px-4 @max-[760px]/workspace:pt-3 @max-[760px]/workspace:pb-1 @max-[760px]/workspace:data-[library=true]:flex"
              data-library={isLibrary() ? "true" : undefined}
            >
              <h2 class="settings-wide-title m-0 text-xl font-semibold tracking-[var(--tracking-tight)] text-ink @max-[760px]/workspace:hidden">
                {label(category())}
              </h2>
              {navTitle()}
              {scopeCaption() && (
                <small class="basis-full text-xs font-medium text-ink-faint @max-[760px]/workspace:hidden">
                  {scopeCaption()}
                </small>
              )}
            </header>
          )}
          <Show when={active() ? `${category()}:${p.projectId ?? ""}` : undefined} keyed>
            {(_panelKey) => {
              const activeCategory = category();
              return (
                <div
                  class={
                    HOST_PANELS.has(activeCategory) ? "settings-configuration-host" : undefined
                  }
                >
                  <PaneBoundary
                    loading={
                      <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] px-[var(--settings-canvas-inline)] py-4 @max-[760px]/workspace:px-4">
                        <SettingsCardSkeleton rows={3} label={t("settingsCore.openingSettings")} />
                      </div>
                    }
                  >
                    {renderPanel(activeCategory)}
                  </PaneBoundary>
                </div>
              );
            }}
          </Show>
        </div>
      </div>
    </section>
  );
}
