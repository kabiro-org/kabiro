import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, latest, Show, untrack } from "solid-js";
import { t } from "../i18n/client";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { SettingsCardSkeleton } from "../ui/settings-controls";
import { createWorkspaceNavigation, WorkspaceNavigationToggle } from "../ui/workspace-navigation";
import { useDesktopShell } from "./desktop-space-state";

type Scope = "personal" | "project" | "system";
type Category =
  | "environment"
  | "monitoring"
  | "people"
  | "models"
  | "skills"
  | "mcp"
  | "limits"
  | "security"
  | "repositories";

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
  limits: definePanel(async () => (await import("../../platform/usage/settings")).UsageSettings),
  environment: definePanel(
    async () => (await import("../../coding/environments/settings")).EnvironmentSettings,
  ),
  people: definePanel(async () => (await import("../../platform/access/settings")).AccessSettings),
};

const KEEP_ALIVE = new Set<Category>([
  "repositories",
  "models",
  "skills",
  "mcp",
  "monitoring",
  "limits",
]);
const HOST_PANELS = new Set<Category>(["models", "skills", "mcp", "monitoring"]);

export function SettingsWorkspace(props: {
  projectId?: string | undefined;
  initialSelection?:
    | { scope: Scope; category: "people" | "security" | "monitoring" | "environment" | "limits" }
    | undefined;
}) {
  const {
    bootstrap,
    userProfile,
    setUserProfile,
    refreshModelAvailability,
    permissions,
    selectedProjectID,
    planning,
    windowState,
    nav,
  } = useDesktopShell();
  const active = () => windowState.hasPane("document");
  const systemManager = () => bootstrap.session.systemManager;
  const project = createMemo(() => {
    const found = props.projectId
      ? planning.projects()?.find((p) => p.id === props.projectId)
      : undefined;
    return found ? { id: found.id, name: found.name } : undefined;
  });
  const projectManager = () => permissions.canManageSettingsProject(project()?.id);
  const developer = () => permissions.canDevelopSettingsProject(project()?.id);
  const openTicket = (ticketID: string, projectID: string) => {
    if (selectedProjectID() !== projectID) nav.selectProject(projectID, false, false);
    nav.selectTicket(ticketID, false, true, projectID);
  };

  let root: HTMLElement | undefined;
  let sidebar: HTMLElement | undefined;
  const navigation = createWorkspaceNavigation({
    root: () => root,
    panel: () => sidebar,
    breakpoint: 760,
    active,
  });
  const canManage = () => projectManager() || systemManager();
  const canSeeModels = () =>
    systemManager() || (Boolean(project()) && (developer() || projectManager()));
  const initialSelection = untrack<{ scope: Scope; category: Category }>(
    () =>
      props.initialSelection ??
      (canSeeModels()
        ? { scope: systemManager() ? "system" : "project", category: "models" }
        : { scope: "personal", category: "security" }),
  );
  const incomingSelection = createMemo(() => props.initialSelection, {
    equals: (a, b) => a?.scope === b?.scope && a?.category === b?.category,
  });
  const [selection, setSelection] = createSignal<{ scope: Scope; category: Category }>(
    (prev) => incomingSelection() ?? prev ?? initialSelection,
  );
  const visited = createMemo<ReadonlySet<Category>>((prev) => {
    if (!active()) return prev ?? new Set<Category>();
    const cat = selection().category;
    return prev?.has(cat) ? prev : new Set([...(prev ?? []), cat]);
  });
  const category = () => selection().category;
  const tabActive = (id: Category) => active() && category() === id;
  const navSelection = () => latest(selection);
  const hasProjectDev = () => Boolean((developer() || canManage()) && project());

  const label = (value: Category, scope: Scope = selection().scope) => {
    if (value === "security")
      return t(
        scope === "system" ? "settingsCore.navCompanySignIn" : "settingsCore.navProfileSecurity",
      );
    if (value === "people")
      return t(scope === "system" ? "settingsCore.navAccounts" : "settingsCore.navMembers");
    if (value === "limits")
      return t(canManage() ? "settingsCore.navUsageLimits" : "settingsCore.navMyUsage");
    return t(
      (
        {
          repositories: "common.repositoryMirrors",
          models: "settingsCore.navModels",
          skills: "common.skills",
          mcp: "common.mcpConnections",
          monitoring: "common.inputsAndPublishing",
          environment: "settingsCore.navEnvironments",
        } as const
      )[value],
    );
  };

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

  const panelSpecs: readonly [Category, () => boolean, () => JSX.Element][] = [
    [
      "repositories",
      systemManager,
      () => <PANELS.repositories active={tabActive("repositories")} projectID={project()?.id} />,
    ],
    [
      "models",
      canSeeModels,
      () => (
        <PANELS.models
          active={tabActive("models")}
          project={project()}
          systemManager={systemManager()}
          projectManager={canManage()}
          developer={developer()}
          onModelsChanged={refreshModelAvailability}
        />
      ),
    ],
    [
      "skills",
      () => true,
      () => (
        <PANELS.skills
          navigation={navTitle()}
          projectId={project()?.id}
          projectName={project()?.name}
          canManageHint={canManage()}
          active={tabActive("skills")}
        />
      ),
    ],
    [
      "mcp",
      () => true,
      () => (
        <PANELS.mcp
          navigation={navTitle()}
          active={tabActive("mcp")}
          projectId={project()?.id}
          projectName={project()?.name}
          canManageHint={canManage()}
        />
      ),
    ],
    [
      "monitoring",
      () => true,
      () => (
        <PANELS.monitoring
          navigation={navTitle()}
          active={tabActive("monitoring")}
          project={project()}
          onOpenTicket={openTicket}
        />
      ),
    ],
    [
      "security",
      () => true,
      () => (
        <PANELS.security
          company={selection().scope === "system"}
          identity={bootstrap.identity}
          profile={userProfile()}
          onProfileSaved={setUserProfile}
        />
      ),
    ],
    [
      "limits",
      () => Boolean(project() || systemManager()),
      () => (
        <PANELS.limits
          active={tabActive("limits")}
          project={project()}
          systemManager={systemManager()}
        />
      ),
    ],
    [
      "environment",
      hasProjectDev,
      () => <PANELS.environment projectID={project()?.id ?? ""} navigation={navTitle()} />,
    ],
    [
      "people",
      canManage,
      () => (
        <PANELS.people
          userID={bootstrap.session.user.id}
          companySignIn={bootstrap.identity.companySignIn}
          project={selection().scope === "project" ? project() : undefined}
          systemManager={systemManager()}
        />
      ),
    ],
  ];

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
                ...(developer() || canManage() ? (["environment"] as Category[]) : []),
                "monitoring",
                ...(canManage() ? (["people"] as Category[]) : []),
              ] as Category[],
            },
          ]
        : []),
      {
        id: "ai-tools",
        scope: (proj ? "project" : systemManager() ? "system" : "personal") as Scope,
        label: t("settingsCore.navGroupAiAgents"),
        categories: [
          ...(canSeeModels() ? (["models"] as Category[]) : []),
          "mcp",
          "skills",
          ...(proj || systemManager() ? (["limits"] as Category[]) : []),
        ] as Category[],
      },
      {
        id: "account",
        scope: "personal" as const,
        label: t("common.account"),
        categories: ["security"] as Category[],
      },
      ...(systemManager()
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
    return ["skills", "mcp", "models", "limits"].includes(cur.category)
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
                  <h3 class="m-0 mb-1.5 px-2 text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase [overflow-wrap:anywhere]">
                    {group().label}
                  </h3>
                  <For each={group().categories} keyed={(v) => v}>
                    {(value) => {
                      const active = () => {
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
                          aria-current={active() ? "page" : undefined}
                          onClick={() => {
                            setSelection({ scope: group().scope, category: value() });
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
          data-skills={category() === "skills" || category() === "mcp" ? "true" : "false"}
        >
          <Show when={category() !== "environment"}>
            <header
              class="settings-content-heading mx-auto flex w-full max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] flex-wrap items-baseline gap-x-3 gap-y-1 px-[var(--settings-canvas-inline)] pt-6 pb-2 data-[library=true]:hidden @max-[760px]/workspace:flex @max-[760px]/workspace:min-h-12 @max-[760px]/workspace:items-center @max-[760px]/workspace:px-4 @max-[760px]/workspace:pt-3 @max-[760px]/workspace:pb-1 @max-[760px]/workspace:data-[library=true]:flex"
              data-library={category() === "skills" || category() === "mcp" ? "true" : undefined}
            >
              <h2 class="settings-wide-title m-0 text-xl font-semibold tracking-[var(--tracking-tight)] text-ink @max-[760px]/workspace:hidden">
                {label(category())}
              </h2>
              {navTitle()}
              <Show when={scopeCaption()}>
                {(caption) => (
                  <small class="basis-full text-xs font-medium text-ink-faint @max-[760px]/workspace:hidden">
                    {caption()}
                  </small>
                )}
              </Show>
            </header>
          </Show>
          <For each={panelSpecs} keyed={([id]) => id}>
            {(spec) => (
              <Show
                when={
                  spec()[1]() &&
                  (KEEP_ALIVE.has(spec()[0]) ? visited().has(spec()[0]) : tabActive(spec()[0]))
                }
              >
                <div
                  class={HOST_PANELS.has(spec()[0]) ? "settings-configuration-host" : undefined}
                  hidden={category() !== spec()[0]}
                >
                  <PaneBoundary
                    loading={
                      <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] px-[var(--settings-canvas-inline)] py-4 @max-[760px]/workspace:px-4">
                        <SettingsCardSkeleton rows={3} label={t("settingsCore.openingSettings")} />
                      </div>
                    }
                  >
                    {spec()[2]()}
                  </PaneBoundary>
                </div>
              </Show>
            )}
          </For>
        </div>
      </div>
    </section>
  );
}
