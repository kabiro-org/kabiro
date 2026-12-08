import { createEffect, createSignal, Show } from "solid-js";
import { FreshAuthentication } from "../../platform/access/fresh-authentication";
import { t } from "../../app/i18n/client";
import { ChoiceSelect } from "../../app/ui/select";
import { getRepositoryMirrorProjects } from "../../platform/server-functions/repository-mirrors";
import { serverCall } from "../../platform/server-functions/result";
import { SettingsCard, SettingsCardSkeleton } from "../../app/ui/settings-controls";
import type { ProjectsLoadState } from "./mirror-state";
import { ProjectMirrors } from "./project-mirrors";

export function RepositoryMirrorSettings(props: {
  active: boolean;
  projectID?: string | undefined;
}) {
  const [projectsState, setProjectsState] = createSignal<ProjectsLoadState>({ kind: "loading" });
  let disposed = false;

  function loadProjects() {
    if (projectsState().kind !== "loaded") setProjectsState({ kind: "loading" });
    void serverCall(getRepositoryMirrorProjects({ data: [] })).then(
      (value) => {
        if (disposed) return;
        const previous = projectsState();
        const existingSelected = previous.kind === "loaded" ? previous.selectedID : "";
        setProjectsState({
          kind: "loaded",
          projects: value,
          selectedID:
            value.find((item) => item.id === existingSelected)?.id ??
            value.find((item) => item.id === props.projectID)?.id ??
            value[0]?.id ??
            "",
        });
      },
      () => {
        if (!disposed)
          setProjectsState({
            kind: "error",
            message: t("settingsOps.mirrorProjectsLoadError"),
          });
      },
    );
  }

  createEffect(
    () => [props.active, props.projectID] as const,
    ([active]) => {
      if (!active) return;
      disposed = false;
      loadProjects();
      return () => {
        disposed = true;
      };
    },
  );

  const loaded = () => {
    const current = projectsState();
    return current.kind === "loaded" ? current : undefined;
  };
  const loadError = () => {
    const current = projectsState();
    return current.kind === "error" ? current.message : "";
  };

  return (
    <section
      class="repository-mirrors grid content-start gap-4 min-w-0 text-sm leading-[var(--leading-body)] max-[760px]:px-4 [&_p]:m-0 [&_p]:[overflow-wrap:anywhere] [&_[role='alert']]:text-danger [&>button]:justify-self-start [&_h3]:m-0 [&_h3]:text-md [&_h3]:font-semibold [&_h3]:tracking-[-0.01em] [&_dl]:m-0 [&_dl]:grid [&_dl]:grid-cols-[max-content_minmax(0,1fr)] [&_dl]:gap-x-4 [&_dl]:gap-y-2 [&_dd]:m-0 [&_dd]:[overflow-wrap:anywhere]"
      aria-label={t("settingsOps.mirrorSectionAria")}
    >
      <FreshAuthentication active={props.active} />
      <Show when={loadError()}>
        <p role="alert">{loadError()}</p>
        <button type="button" class="quiet-button justify-self-start" onClick={loadProjects}>
          {t("settingsOps.mirrorReloadProjectsBtn")}
        </button>
      </Show>
      <Show
        when={loaded()}
        fallback={
          <Show when={!loadError()}>
            <SettingsCardSkeleton rows={3} label={t("settingsOps.mirrorLoadingProjects")} />
          </Show>
        }
      >
        {(state) => (
          <SettingsCard
            title={t("settingsOps.mirrorSectionAria")}
            description={t("settingsOps.mirrorIntro1")}
          >
            <div class="grid gap-4">
              <p class="text-xs text-ink-muted">{t("settingsOps.mirrorIntro2")}</p>
              <Show
                when={state().projects.length}
                fallback={<p>{t("settingsOps.mirrorNoProjects")}</p>}
              >
                <div class="control-field">
                  <span class="text-sm font-medium">{t("settingsOps.scopeProject")}</span>
                  <ChoiceSelect
                    aria-label={t("settingsOps.scopeProject")}
                    value={state().selectedID}
                    options={state().projects.map((item) => ({
                      value: item.id,
                      label: item.name,
                    }))}
                    onChange={(selectedID) => {
                      setProjectsState((current) =>
                        current.kind === "loaded" ? { ...current, selectedID } : current,
                      );
                    }}
                  />
                </div>
                <Show when={state().selectedID} keyed>
                  {(id) => <ProjectMirrors projectID={id} active={props.active} />}
                </Show>
              </Show>
            </div>
          </SettingsCard>
        )}
      </Show>
    </section>
  );
}
