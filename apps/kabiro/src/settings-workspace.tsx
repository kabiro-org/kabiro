import { createSignal, For, Loading, latest, lazy, Show, untrack } from "solid-js";
import type { UserProfileSnapshot } from "./access/profile-settings";
import { rememberSettingsReturn } from "./access/settings-return";
import { t } from "./i18n/client";
import { SettingsCardSkeleton } from "./ui/settings-controls";
import { createWorkspaceNavigation, WorkspaceNavigationToggle } from "./ui/workspace-navigation";

const SecuritySettings = lazy(async () => ({
  default: (await import("./access/security-settings")).SecuritySettings,
}));
const AccessSettings = lazy(async () => ({
  default: (await import("./access/settings")).AccessSettings,
}));
const EnvironmentSettings = lazy(async () => ({
  default: (await import("./environments/settings")).EnvironmentSettings,
}));
const ProjectSetupSettings = lazy(async () => ({
  default: (await import("./setup/settings")).ProjectSetupSettings,
}));
const MCPLibrary = lazy(async () => ({ default: (await import("./mcp/library")).MCPLibrary }));
const ModelSettings = lazy(async () => ({
  default: (await import("./models/settings")).ModelSettings,
}));
const SkillLibrary = lazy(async () => ({
  default: (await import("./skills/library")).SkillLibrary,
}));
const MonitoringSettings = lazy(async () => ({
  default: (await import("./monitoring/settings")).MonitoringSettings,
}));
const ReleaseSettings = lazy(async () => ({
  default: (await import("./releases/settings")).ReleaseSettings,
}));
const UsageSettings = lazy(async () => ({
  default: (await import("./usage/settings")).UsageSettings,
}));
const LearningSettings = lazy(async () => ({
  default: (await import("./learning/settings")).LearningSettings,
}));
const RepositoryMirrorSettings = lazy(async () => ({
  default: (await import("./repository-mirrors/settings")).RepositoryMirrorSettings,
}));

type Scope = "personal" | "project" | "system";
type Category =
  | "environment"
  | "monitoring"
  | "releases"
  | "people"
  | "setup"
  | "models"
  | "skills"
  | "mcp"
  | "usage"
  | "limits"
  | "security"
  | "repositories";

export function SettingsWorkspace(props: {
  active?: boolean;
  userID: string;
  userProfile?: UserProfileSnapshot | undefined;
  onProfileSaved?: ((profile: UserProfileSnapshot) => void) | undefined;
  project: { id: string; name: string } | undefined;
  systemManager: boolean;
  projectManager: boolean;
  developer: boolean;
  onModelsChanged?: (() => Promise<void>) | undefined;
  onOpenTicket?: ((id: string, projectId: string) => void) | undefined;
  initialSelection?: { scope: Scope; category: "people" | "security" | "monitoring" } | undefined;
}) {
  let root: HTMLElement | undefined;
  let sidebar: HTMLElement | undefined;
  const navigation = createWorkspaceNavigation({
    root: () => root,
    panel: () => sidebar,
    breakpoint: 760,
    active: () => props.active !== false,
  });
  const initialSelection = untrack<{ scope: Scope; category: Category }>(() => {
    if (props.initialSelection) return props.initialSelection;
    const canSeeModels =
      props.systemManager || (Boolean(props.project) && (props.developer || props.projectManager));
    if (canSeeModels) {
      return {
        scope: props.systemManager ? "system" : "project",
        category: "models",
      };
    }
    if (props.project && props.projectManager) {
      return { scope: "project", category: "people" };
    }
    return { scope: "personal", category: "security" };
  });
  const [selection, select] = createSignal<{ scope: Scope; category: Category }>(initialSelection);
  const [visited, setVisited] = createSignal<ReadonlySet<Category>>(
    new Set([initialSelection.category]),
  );
  function preloadCategory(value: Category) {
    switch (value) {
      case "security":
        void import("./access/security-settings");
        break;
      case "people":
        void import("./access/settings");
        break;
      case "environment":
        void import("./environments/settings");
        break;
      case "setup":
        void import("./setup/settings");
        break;
      case "mcp":
        void import("./mcp/library");
        break;
      case "models":
        void import("./models/settings");
        break;
      case "skills":
        void import("./skills/library");
        break;
      case "monitoring":
        void import("./monitoring/settings");
        break;
      case "releases":
        void import("./releases/settings");
        break;
      case "limits":
        void import("./usage/settings");
        break;
      case "usage":
        void import("./learning/settings");
        break;
      case "repositories":
        void import("./repository-mirrors/settings");
        break;
    }
  }

  function setSelection(next: { scope: Scope; category: Category }) {
    setVisited((previous) =>
      previous.has(next.category) ? previous : new Set([...previous, next.category]),
    );
    select(next);
  }
  const category = () => selection().category;
  const [monitoringSetup, setMonitoringSetup] = createSignal<{
    id: string;
    projectId: string;
    projectName: string;
  }>();
  const [monitoringSource, setMonitoringSource] = createSignal<{
    id: string;
    projectId: string;
    connectionId: string;
  }>();
  const beforeCompanySignIn = () => {
    const current = selection();
    if (current.category !== "people" && current.category !== "security") return;
    rememberSettingsReturn({
      userID: props.userID,
      project: props.project,
      ...current,
      category: current.category,
    });
  };
  const canManage = () => props.projectManager || props.systemManager;
  const canSeeModels = () =>
    props.systemManager || (Boolean(props.project) && (props.developer || props.projectManager));
  const pendingSelection = () => latest(selection);
  const navigationSelection = () => {
    const active = pendingSelection();
    return active.category === "mcp" && monitoringSetup()
      ? { scope: "project" as const, category: "monitoring" as const }
      : active;
  };

  const groups = () => [
    {
      id: "ai-tools",
      scope: (props.project ? "project" : props.systemManager ? "system" : "personal") as Scope,
      label: t("settingsCore.navGroupAiAgents"),
      categories: [
        "skills",
        "mcp",
        ...(canSeeModels() ? (["models"] as Category[]) : []),
        ...(props.project || props.systemManager ? (["usage", "limits"] as Category[]) : []),
      ] as Category[],
    },
    ...(props.project
      ? [
          {
            id: "project",
            scope: "project" as const,
            label: t("settingsCore.navGroupProject", { name: props.project.name }),
            categories: [
              ...(props.developer || canManage() ? (["environment"] as Category[]) : []),
              "monitoring",
              "releases",
              ...(canManage() ? (["people"] as Category[]) : []),
              ...(props.developer || canManage() ? (["setup"] as Category[]) : []),
            ] as Category[],
          },
        ]
      : []),
    {
      id: "account",
      scope: "personal" as const,
      label: t("common.account"),
      categories: ["security"] as Category[],
    },
    ...(props.systemManager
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

  const label = (value: Category, scope: Scope = selection().scope) =>
    ({
      environment: t("settingsCore.navEnvironments"),
      monitoring: t("settingsCore.navInputsDelivery"),
      releases: t("settingsCore.navReleases"),
      people: scope === "system" ? t("settingsCore.navAccounts") : t("settingsCore.navMembers"),
      setup: t("settingsCore.navSetup"),
      models: t("settingsCore.navModels"),
      skills: t("settingsCore.navSkills"),
      mcp: t("settingsCore.navMcpConnections"),
      usage: t("settingsCore.navSelfLearning"),
      limits: canManage() ? t("settingsCore.navUsageLimits") : t("settingsCore.navMyUsage"),
      security:
        scope === "system"
          ? t("settingsCore.navCompanySignIn")
          : t("settingsCore.navProfileSecurity"),
      repositories: t("settingsCore.navRepositoryMirrors"),
    })[value];

  const isCurrentItem = (groupScope: Scope, value: Category) => {
    const active = navigationSelection();
    if (active.category !== value) return false;
    if (value === "people" || value === "security") return active.scope === groupScope;
    return true;
  };

  const scopeCaption = () => {
    const current = selection();
    if (current.category === "skills" || current.category === "mcp") return "";
    if (
      current.category === "models" ||
      current.category === "usage" ||
      current.category === "limits"
    )
      return "";
    if (current.scope === "system") return t("settingsCore.navGroupAdministration");
    if (current.scope === "personal") return t("settingsCore.scopePersonalAccount");
    return props.project?.name ?? "";
  };

  const navigationTitle = () => (
    <h2
      class="settings-navigation-title m-0 hidden text-xl font-semibold tracking-[var(--tracking-tight)] text-ink max-[760px]:block"
      aria-label={label(navigationSelection().category, navigationSelection().scope)}
    >
      <WorkspaceNavigationToggle
        navigation={navigation}
        label={t("settingsCore.chooseSettingsPage")}
        title={label(navigationSelection().category, navigationSelection().scope)}
      />
    </h2>
  );

  return (
    <section
      ref={root}
      class="settings-workspace workspace-navigation-container min-h-full bg-transparent"
      aria-label={t("common.settings")}
    >
      <div class="settings-layout [--settings-canvas-max:52rem] [--settings-gallery-max:76rem] [--settings-canvas-inline:calc(var(--space-6)+var(--space-1))] grid h-full min-h-0 grid-cols-[var(--history-panel-width)_minmax(0,1fr)] overflow-hidden max-[760px]:[--settings-canvas-inline:var(--space-4)] max-[760px]:grid-cols-[minmax(0,1fr)]">
        <nav
          ref={sidebar}
          class="settings-sidebar min-h-0 overflow-y-auto border-r border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] px-3 py-4 max-[760px]:absolute max-[760px]:top-[var(--navigation-menu-top,var(--space-12))] max-[760px]:left-[var(--navigation-menu-left,var(--space-3))] max-[760px]:z-[var(--layer-menu)] max-[760px]:hidden max-[760px]:max-h-[var(--navigation-menu-height,calc(100%-var(--space-12)))] max-[760px]:w-[min(20rem,calc(100%-var(--space-4)))] max-[760px]:min-w-0 max-[760px]:overflow-auto max-[760px]:overscroll-contain max-[760px]:rounded-[var(--popover-radius)] max-[760px]:border max-[760px]:border-glass-border max-[760px]:bg-popover max-[760px]:[background-image:var(--glass-sheen)] max-[760px]:p-3 max-[760px]:shadow-float max-[760px]:[backdrop-filter:var(--backdrop-popover)] max-[760px]:[scrollbar-color:var(--line-strong)_transparent] max-[760px]:data-[navigation-open=true]:block"
          id={navigation.id}
          data-navigation-open={navigation.open() ? "true" : "false"}
          aria-label={t("settingsCore.settingsNavigationAria")}
        >
          <h2 class="sr-only max-[760px]:hidden">{t("common.settings")}</h2>
          <div class="settings-navigation-groups">
            <For each={groups()} keyed={(group) => group.id}>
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
                  <For each={group().categories}>
                    {(value) => (
                      <button
                        type="button"
                        class="min-h-[var(--control-height)] w-full scroll-my-1 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted shadow-none transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink max-[760px]:min-h-11 pointer-coarse:min-h-[var(--touch-target)]"
                        aria-current={isCurrentItem(group().scope, value) ? "page" : undefined}
                        onPointerEnter={() => preloadCategory(value)}
                        onFocus={() => preloadCategory(value)}
                        onClick={() => {
                          if (value === "mcp") setMonitoringSetup(undefined);
                          setSelection({ scope: group().scope, category: value });
                          navigation.close(true);
                        }}
                      >
                        {label(value, group().scope)}
                      </button>
                    )}
                  </For>
                </section>
              )}
            </For>
          </div>
        </nav>
        <div
          class="settings-content min-h-0 min-w-0 overflow-auto overscroll-contain [scrollbar-gutter:stable] data-[skills=true]:flex data-[skills=true]:flex-col data-[skills=true]:overflow-hidden data-[skills=true]:[&>.settings-configuration-host]:mx-auto data-[skills=true]:[&>.settings-configuration-host]:min-h-0 data-[skills=true]:[&>.settings-configuration-host]:w-full data-[skills=true]:[&>.settings-configuration-host]:max-w-[calc(var(--settings-gallery-max)+2*var(--settings-canvas-inline))] data-[skills=true]:[&>.settings-configuration-host]:flex-1 data-[skills=true]:[&_.settings-configuration]:h-full data-[skills=true]:[&_.settings-configuration]:min-h-0 [&_form>button[type='submit']]:justify-self-end [&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:mx-auto [&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:w-full [&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] [&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:px-[var(--settings-canvas-inline)] [&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:pt-4 [&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:pb-8 [&_:is(.environment-settings,.input-settings)]:pt-6 [&_.environment-settings_button.environment-variable-name]:min-h-0 [&_.environment-settings_button.environment-variable-name]:max-w-full [&_.environment-settings_button.environment-variable-name]:border-0 [&_.environment-settings_button.environment-variable-name]:bg-transparent [&_.environment-settings_button.environment-variable-name]:p-0 [&_.environment-settings_button.environment-variable-name]:text-left [&_.environment-settings_button.environment-variable-name]:text-inherit [&_.environment-settings_button.environment-variable-name:hover:not(:disabled)]:bg-transparent [&_.environment-settings_button.environment-variable-name:hover:not(:disabled)]:underline [&_.environment-settings_button.environment-variable-name:hover:not(:disabled)]:underline-offset-[3px] pointer-coarse:[&_.environment-settings_button.environment-variable-name]:min-h-[var(--touch-target)] [&_.settings-scope-description]:mx-0 [&_.settings-scope-description]:mt-1 [&_.settings-scope-description]:mb-0 [&_.settings-scope-description]:px-[var(--settings-canvas-inline)] [&_.settings-scope-description]:text-sm [&_.settings-scope-description]:text-ink-muted max-[760px]:[&_.input-wide-title]:hidden max-[760px]:[&_.workspace-navigation-trigger]:inline-flex max-[760px]:[&_.workspace-action-leading]:flex max-[760px]:[&:has(>.settings-configuration-host:not([hidden])_.skill-library[data-monitoring='true'])>.settings-content-heading]:hidden max-[760px]:[&:has(>.settings-configuration-host:not([hidden])_.skill-library>.skill-library-heading:not([hidden])_.workspace-navigation-trigger)>.settings-content-heading]:hidden max-[760px]:[&:has(>.settings-configuration-host:not([hidden])_.input-overview-heading)>.settings-content-heading[data-inputs='true']]:hidden max-[760px]:[&_.skill-library:not([data-monitoring='true'])>.skill-library-heading>.skill-library-title]:hidden max-[760px]:[&_.skill-library-heading>.workspace-action-bar]:w-full max-[760px]:[&_.skill-library-heading>.workspace-action-bar]:flex-[1_0_100%] max-[760px]:[&_.input-overview-heading]:gap-x-2 max-[760px]:[&_.input-overview-heading]:gap-y-1 max-[760px]:[&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:px-4 max-[760px]:[&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:pt-3 max-[760px]:[&_:is(.work-settings,.model-settings-body,.usage-settings,.release-settings,.repository-mirrors,.setup-settings)]:pb-5 max-[760px]:[&_:is(.environment-settings,.input-settings)]:pt-3 max-[760px]:[&_.skill-library-heading]:px-4 max-[760px]:[&_.skill-library-heading]:pt-2 max-[760px]:[&_.settings-scope-description]:px-4"
          data-skills={category() === "skills" || category() === "mcp" ? "true" : "false"}
        >
          <Show when={category() !== "environment"}>
            <header
              class="settings-content-heading mx-auto flex w-full max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] flex-wrap items-baseline gap-x-3 gap-y-1 px-[var(--settings-canvas-inline)] pt-6 pb-2 data-[inputs=true]:hidden data-[library=true]:hidden max-[760px]:flex max-[760px]:min-h-12 max-[760px]:items-center max-[760px]:px-4 max-[760px]:pt-3 max-[760px]:pb-1 max-[760px]:data-[inputs=true]:flex max-[760px]:data-[library=true]:flex"
              data-library={category() === "skills" || category() === "mcp" ? "true" : undefined}
              data-inputs={category() === "monitoring" ? "true" : undefined}
            >
              <h2 class="settings-wide-title m-0 text-xl font-semibold tracking-[var(--tracking-tight)] text-ink max-[760px]:hidden">
                {label(category())}
              </h2>
              {navigationTitle()}
              <Show when={scopeCaption()}>
                {(caption) => (
                  <small class="basis-full text-xs font-medium text-ink-faint max-[760px]:hidden">
                    {caption()}
                  </small>
                )}
              </Show>
            </header>
          </Show>
          <Loading
            fallback={
              <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max)+2*var(--settings-canvas-inline))] px-[var(--settings-canvas-inline)] py-4 max-[760px]:px-4">
                <SettingsCardSkeleton
                  rows={3}
                  hasFooter
                  label={t("settingsCore.openingSettings")}
                />
              </div>
            }
          >
            <Show when={visited().has("repositories") && props.systemManager}>
              <div hidden={category() !== "repositories"}>
                <RepositoryMirrorSettings
                  active={props.active !== false && category() === "repositories"}
                  projectID={props.project?.id}
                />
              </div>
            </Show>
            <Show when={visited().has("models") && canSeeModels()}>
              <div class="settings-configuration-host" hidden={category() !== "models"}>
                <ModelSettings
                  active={props.active !== false && category() === "models"}
                  project={props.project}
                  systemManager={props.systemManager}
                  projectManager={canManage()}
                  developer={props.developer}
                  onModelsChanged={props.onModelsChanged}
                />
              </div>
            </Show>
            <Show when={visited().has("skills")}>
              <div class="settings-configuration-host" hidden={category() !== "skills"}>
                <SkillLibrary
                  navigation={navigationTitle()}
                  projectId={props.project?.id}
                  projectName={props.project?.name}
                  canManageHint={canManage()}
                  active={props.active !== false && category() === "skills"}
                />
              </div>
            </Show>
            <Show when={visited().has("releases") && props.project}>
              {(project) => (
                <div hidden={category() !== "releases"}>
                  <ReleaseSettings
                    projectID={project().id}
                    active={props.active !== false && category() === "releases"}
                  />
                </div>
              )}
            </Show>
            <Show when={visited().has("mcp")}>
              <div class="settings-configuration-host" hidden={category() !== "mcp"}>
                <MCPLibrary
                  navigation={navigationTitle()}
                  active={props.active !== false && category() === "mcp"}
                  projectId={props.project?.id}
                  projectName={props.project?.name}
                  canManageHint={canManage()}
                  monitoringSetup={monitoringSetup()}
                  onMonitoringReturn={(connectionId) => {
                    const setup = monitoringSetup();
                    if (setup && setup.projectId === props.project?.id && connectionId)
                      setMonitoringSource({
                        id: crypto.randomUUID(),
                        projectId: setup.projectId,
                        connectionId,
                      });
                    setMonitoringSetup(undefined);
                    setSelection({ scope: "project", category: "monitoring" });
                  }}
                />
              </div>
            </Show>
            <Show when={visited().has("monitoring")}>
              <div class="settings-configuration-host" hidden={category() !== "monitoring"}>
                <MonitoringSettings
                  navigation={navigationTitle()}
                  active={props.active !== false && category() === "monitoring"}
                  project={props.project}
                  sourceRequest={monitoringSource()}
                  onOpenMCP={() => {
                    if (!props.project) return;
                    setMonitoringSetup({
                      id: crypto.randomUUID(),
                      projectId: props.project.id,
                      projectName: props.project.name,
                    });
                    setSelection({ scope: "project", category: "mcp" });
                  }}
                  onOpenTicket={props.onOpenTicket}
                />
              </div>
            </Show>
            <Show when={visited().has("security")}>
              <div hidden={category() !== "security"}>
                <SecuritySettings
                  company={selection().scope === "system"}
                  beforeCompanySignIn={beforeCompanySignIn}
                  profile={props.userProfile}
                  onProfileSaved={props.onProfileSaved}
                />
              </div>
            </Show>
            <Show when={visited().has("usage") && (props.project || props.systemManager)}>
              <div hidden={category() !== "usage"}>
                <LearningSettings
                  project={props.project}
                  systemManager={props.systemManager}
                  onOpenTicket={props.onOpenTicket}
                />
              </div>
            </Show>
            <Show when={visited().has("limits") && (props.project || props.systemManager)}>
              <div hidden={category() !== "limits"}>
                <UsageSettings project={props.project} systemManager={props.systemManager} />
              </div>
            </Show>
            <Show
              when={
                visited().has("environment") && (props.developer || canManage()) && props.project
              }
            >
              {(project) => (
                <div hidden={category() !== "environment"}>
                  <EnvironmentSettings projectID={project().id} navigation={navigationTitle()} />
                </div>
              )}
            </Show>
            <Show
              when={visited().has("setup") && (props.developer || canManage()) && props.project}
            >
              {(project) => (
                <div hidden={category() !== "setup"}>
                  <ProjectSetupSettings
                    projectID={project().id}
                    userID={props.userID}
                    canManage={canManage()}
                  />
                </div>
              )}
            </Show>
            <Show when={visited().has("people") && canManage()}>
              <div hidden={category() !== "people"}>
                <AccessSettings
                  userID={props.userID}
                  project={selection().scope === "project" ? props.project : undefined}
                  systemManager={props.systemManager}
                  beforeCompanySignIn={beforeCompanySignIn}
                />
              </div>
            </Show>
          </Loading>
        </div>
      </div>
    </section>
  );
}
