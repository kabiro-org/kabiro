import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import { resolveScopedChoice } from "#domain/schema-primitives";
import {
  type LibraryChoice,
  type MCPDefinition,
  type MCPLibraryEntry,
  type MCPLibraryView,
  mcpCover,
  mcpDefinitionInput,
  recommendedMCPs,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { rpc } from "../../platform/rpc/client";
import { createSettingsAction } from "../../shared/settings-action";

const GRID =
  "grid grid-cols-3 items-start gap-x-5 gap-y-6 @max-[680px]/skill-library:grid-cols-2 @max-[360px]/skill-library:grid-cols-1";
const ROLES = ["planning", "build"] as const;
const roleLabel = (role: SkillRole) => t(role === "planning" ? "common.planning" : "common.build");
const scopeLabel = (scope: SkillScope) =>
  t(
    scope === "system"
      ? "common.brandName"
      : scope === "project"
        ? "common.project"
        : "settingsOps.scopeOnlyMe",
  );
const authLabel = (auth: MCPDefinition["authType"]) =>
  t(
    auth === "none"
      ? "mcpLibrary.none"
      : auth === "bearer"
        ? "mcpLibrary.bearer"
        : "mcpLibrary.header",
  );
const host = (endpoint: string) => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "";
  }
};
const starterDescription = (provider: string) =>
  t(
    provider === "sentry"
      ? "mcpLibrary.sentryDescription"
      : provider === "datadog"
        ? "mcpLibrary.datadogDescription"
        : "mcpLibrary.customDescription",
  );
const Cover = (p: { src: string }) => (
  <img
    class="mcp-cover block aspect-[3/2] h-auto w-full rounded-sm object-cover"
    src={p.src}
    width="600"
    height="400"
    alt=""
    loading="lazy"
    decoding="async"
  />
);
const Back = (p: { disabled?: boolean; onClick: () => void }) => (
  <Button variant="ghost" size="sm" disabled={Boolean(p.disabled)} onClick={p.onClick}>
    <Icon name="chevron-left" />
    {t("settingsOps.backToLibrary")}
  </Button>
);

function MCPEditor(p: {
  initial: MCPDefinition;
  entry?: MCPLibraryEntry | undefined;
  scope: SkillScope;
  projectId?: string | undefined;
  capabilities: { canManageSystem: boolean; canManageProject: boolean };
  onSaved: (id: string, scope: SkillScope) => void;
  onCancel: () => void;
}) {
  const [content, setContent] = createSignal<MCPDefinition>(
    untrack(() => ({ ...p.initial, roles: [...p.initial.roles] })),
  );
  const [scope, setScope] = createSignal(untrack(() => p.entry?.scope ?? p.scope));
  const [secret, setSecret] = createSignal("");
  const [clearSecret, setClearSecret] = createSignal(false);
  const id = untrack(() => p.entry?.id ?? crypto.randomUUID());
  const projectId = untrack(() => p.projectId);
  const action = createSettingsAction({ fallbackError: t("mcpLibrary.failure") });
  const patch = (value: Partial<MCPDefinition>) => setContent((cur) => ({ ...cur, ...value }));
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    if (action.busy()) return;
    const parsed = mcpDefinitionInput.safeParse(content());
    if (!parsed.success)
      return action.setError(parsed.error.issues[0]?.message ?? t("mcpLibrary.failure"));
    const target = scope();
    await action.run(async () => {
      await rpc.saveMCPDefinition({
        libraryId: id,
        scope: target,
        ...(projectId ? { projectId } : {}),
        content: parsed.data,
        ...(clearSecret() ? { secret: null } : secret().trim() ? { secret: secret().trim() } : {}),
      });
      setSecret("");
      p.onSaved(id, target);
    });
  };
  return (
    <form
      class="mcp-editor grid max-w-[var(--settings-canvas-max)] gap-3"
      aria-label={t("mcpLibrary.editor")}
      onSubmit={(e) => void save(e)}
    >
      <Back disabled={action.busy()} onClick={p.onCancel} />
      <h3>{t("mcpLibrary.editor")}</h3>
      <Show when={!p.entry}>
        <div class="flex flex-wrap gap-2">
          <For each={recommendedMCPs}>
            {(preset) => (
              <Button
                variant="quiet"
                size="sm"
                disabled={action.busy()}
                onClick={() => {
                  setContent({
                    ...preset,
                    name: preset.provider === "custom" ? t("mcpLibrary.custom") : preset.name,
                    description: starterDescription(preset.provider),
                    roles: [...preset.roles],
                  });
                  setSecret("");
                  setClearSecret(false);
                }}
              >
                {preset.provider === "custom" ? t("mcpLibrary.custom") : preset.name}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <label>
        {t("common.name")}
        <Input
          required
          maxlength={100}
          value={content().name}
          disabled={action.busy()}
          onValueChange={(name) => patch({ name })}
        />
      </label>
      <label>
        {t("mcpLibrary.key")}
        <Input
          required
          maxlength={64}
          value={content().key}
          disabled={action.busy()}
          onValueChange={(key) => patch({ key })}
        />
      </label>
      <label>
        {t("settingsOps.fieldWhenToUse")}
        <Textarea
          required
          rows={2}
          maxlength={500}
          value={content().description}
          disabled={action.busy()}
          onValueChange={(description) => patch({ description })}
        />
      </label>
      <label>
        {t("mcpLibrary.endpoint")}
        <Input
          required
          type="url"
          maxlength={2000}
          placeholder="https://example.com/mcp"
          value={content().endpoint}
          disabled={action.busy()}
          onValueChange={(endpoint) => patch({ endpoint })}
        />
      </label>
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("mcpLibrary.provider")}</span>
        <ChoiceSelect
          aria-label={t("mcpLibrary.provider")}
          value={content().provider}
          disabled={action.busy()}
          options={[
            { value: "custom", label: t("mcpLibrary.custom") },
            { value: "sentry", label: "Sentry" },
            { value: "datadog", label: "Datadog" },
          ]}
          onChange={(provider) => patch({ provider: provider as MCPDefinition["provider"] })}
        />
      </div>
      <fieldset class="m-0 grid min-w-0 gap-2 border-0 p-0">
        <legend class="mb-2 font-medium">{t("settingsOps.skillsAvailableIn")}</legend>
        <For each={ROLES}>
          {(role) => (
            <label class="flex! items-center gap-2">
              <Checkbox
                checked={content().roles.includes(role)}
                disabled={action.busy()}
                onCheckedChange={(on) =>
                  patch({
                    roles:
                      on === true
                        ? [...content().roles, role]
                        : content().roles.filter((r) => r !== role),
                  })
                }
              />
              {roleLabel(role)}
            </label>
          )}
        </For>
      </fieldset>
      <div class="grid gap-1">
        <span class="text-sm font-medium">{t("common.availableTo")}</span>
        <ChoiceSelect
          aria-label={t("common.availableTo")}
          value={scope()}
          disabled={action.busy() || Boolean(p.entry)}
          options={[
            { value: "personal", label: scopeLabel("personal") },
            ...(p.capabilities.canManageProject && projectId
              ? [{ value: "project", label: scopeLabel("project") }]
              : []),
            ...(p.capabilities.canManageSystem
              ? [{ value: "system", label: scopeLabel("system") }]
              : []),
          ]}
          onChange={(scope) => setScope(scope as SkillScope)}
        />
      </div>
      <section class="grid gap-3 border-t border-line-subtle pt-4">
        <h4>{t("mcpLibrary.auth")}</h4>
        <ChoiceSelect
          aria-label={t("mcpLibrary.auth")}
          value={content().authType}
          disabled={action.busy()}
          options={["none", "bearer", "header"].map((auth) => ({
            value: auth,
            label: authLabel(auth as MCPDefinition["authType"]),
          }))}
          onChange={(authType) => patch({ authType: authType as MCPDefinition["authType"] })}
        />
        <Show when={content().authType === "header"}>
          <label>
            {t("mcpLibrary.headerName")}
            <Input
              required
              maxlength={100}
              value={content().authHeader ?? ""}
              disabled={action.busy()}
              onValueChange={(authHeader) => patch({ authHeader })}
            />
          </label>
        </Show>
        <Show when={content().authType !== "none"}>
          <label>
            {t("mcpLibrary.secret")}
            <Input
              type="password"
              autocomplete="new-password"
              maxlength={16000}
              value={secret()}
              disabled={action.busy() || clearSecret()}
              onValueChange={setSecret}
            />
          </label>
          <Show when={p.entry?.hasSecret}>
            <p class="text-xs text-ink-muted">{t("mcpLibrary.keepSecret")}</p>
            <label class="flex! items-center gap-2">
              <Checkbox
                checked={clearSecret()}
                disabled={action.busy()}
                onCheckedChange={(on) => {
                  setClearSecret(on === true);
                  setSecret("");
                }}
              />
              {t("mcpLibrary.clearSecret")}
            </label>
          </Show>
        </Show>
      </section>
      <Show when={action.error()}>
        <p role="alert" class="text-danger">
          {action.error()}
        </p>
      </Show>
      <footer class="flex flex-wrap items-center justify-end gap-2">
        <Button variant="quiet" size="md" disabled={action.busy()} onClick={p.onCancel}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" size="md" type="submit" disabled={action.busy()}>
          {t(action.busy() ? "common.saving" : "mcpLibrary.save")}
        </Button>
      </footer>
    </form>
  );
}

export function MCPLibrary(p: {
  active?: boolean | undefined;
  navigation?: JSX.Element;
  projectId?: string | undefined;
  projectName?: string | undefined;
}) {
  const [scope, setScope] = createSignal<SkillScope>("personal");
  const [search, setSearch] = createSignal("");
  type Screen =
    | { kind: "gallery" }
    | { kind: "detail"; id: string }
    | { kind: "editor"; initial: MCPDefinition; entry?: MCPLibraryEntry };
  const [screen, setScreen] = createSignal<Screen>({ kind: "gallery" });
  const [confirmDeleteId, setConfirmDeleteId] = createSignal<string | undefined>();
  const [preview, setPreview] = createSignal<{ id: string; tools: string[] } | undefined>();
  const action = createSettingsAction({ fallbackError: t("mcpLibrary.failure") });
  const query = createAsyncRead<MCPLibraryView, string | null>({
    scope: createMemo(() => (p.active === false ? undefined : (p.projectId ?? null))),
    fetch: (pid, signal) => rpc.getMCPLibrary(pid ? { projectId: pid } : undefined, signal),
    fallbackError: t("mcpLibrary.loadFailure"),
  });
  const view = query.data;
  const scopeOptions = () => [
    { id: "personal" as const, label: scopeLabel("personal") },
    ...(view()?.canManageProject && p.projectId
      ? [{ id: "project" as const, label: p.projectName ?? scopeLabel("project") }]
      : []),
    ...(view()?.canManageSystem ? [{ id: "system" as const, label: scopeLabel("system") }] : []),
  ];
  const currentScope = () =>
    scopeOptions().some((s) => s.id === scope()) ? scope() : ("personal" as const);
  const entries = createMemo(() =>
    (view()?.entries ?? [])
      .filter(
        (e) =>
          (currentScope() === "personal" ||
            (e.scope !== "personal" && (currentScope() !== "system" || e.scope === "system"))) &&
          `${e.current.content.name} ${e.current.content.description} ${e.current.content.endpoint}`
            .toLowerCase()
            .includes(search().trim().toLowerCase()),
      )
      .toSorted((a, b) => a.current.content.name.localeCompare(b.current.content.name)),
  );
  const selected = () => {
    const s = screen();
    return s.kind === "detail" ? view()?.entries.find((e) => e.id === s.id) : undefined;
  };
  const editor = () => {
    const s = screen();
    return s.kind === "editor" ? s : undefined;
  };
  const edit = (initial = recommendedMCPs[2] as MCPDefinition, entry?: MCPLibraryEntry) => {
    action.reset();
    setScreen({
      kind: "editor",
      initial: {
        ...initial,
        description: entry ? initial.description : starterDescription(initial.provider),
        name: !entry && initial.provider === "custom" ? t("mcpLibrary.custom") : initial.name,
      },
      ...(entry ? { entry } : {}),
    });
  };
  const mutate = (run: () => Promise<unknown>) =>
    action.run(
      async () => {
        await run();
        await query.reload();
      },
      { notice: () => t("mcpLibrary.saved") },
    );
  const choice = (entry: MCPLibraryEntry, role: SkillRole) =>
    (view()?.choices ?? []).find(
      (c) => c.libraryId === entry.id && c.role === role && c.scope === currentScope(),
    );
  const enabled = (entry: MCPLibraryEntry) =>
    ROLES.some(
      (role) =>
        entry.current.content.roles.includes(role) &&
        resolveScopedChoice(
          (view()?.choices ?? []).filter(
            (c) =>
              currentScope() === "personal" ||
              (c.scope !== "personal" && (currentScope() !== "system" || c.scope === "system")),
          ),
          entry.id,
          role,
        )?.state === "enable",
    );
  return (
    <div class="mcp-library skill-library @container/skill-library overflow-y-auto overscroll-contain">
      <Switch
        fallback={
          <>
            <header class="workspace-heading mb-3 items-center">
              <div class="workspace-heading-title">
                <h2>{t("mcpLibrary.title")}</h2>
              </div>
              <WorkspaceActionBar label={t("mcpLibrary.title")} leading={p.navigation}>
                <Input
                  type="search"
                  class="w-[clamp(150px,18vw,220px)]"
                  aria-label={t("mcpLibrary.search")}
                  placeholder={t("mcpLibrary.search")}
                  value={search()}
                  onValueChange={setSearch}
                />
                <button
                  type="button"
                  class="workspace-action"
                  data-primary="true"
                  disabled={action.busy()}
                  onClick={() => edit()}
                >
                  {t("mcpLibrary.add")}
                </button>
              </WorkspaceActionBar>
            </header>
            <p class="mb-4 text-ink-muted">{t("mcpLibrary.subtitle")}</p>
            <div class="mb-4 border-b border-line-subtle pb-3">
              <SettingsScopeTabs
                label={t("settingsOps.skillsScopeAria")}
                options={scopeOptions()}
                value={currentScope()}
                onChange={setScope}
              />
            </div>
            <section
              class={`mcp-gallery ${GRID}`}
              aria-label={t("mcpLibrary.title")}
              aria-busy={query.loading() ? "true" : "false"}
            >
              <For each={entries()} keyed={(e) => e.id}>
                {(entry) => (
                  <article class="min-w-0">
                    <button
                      type="button"
                      class="group block w-full border-0 bg-transparent p-0 text-left text-sm font-normal [overflow-wrap:anywhere]"
                      onClick={() => {
                        setPreview(undefined);
                        action.reset();
                        setScreen({ kind: "detail", id: entry().id });
                      }}
                    >
                      <Cover src={entry().cover} />
                      <span class="mt-2 block text-md font-semibold group-hover:text-river-deep group-hover:underline">
                        {entry().current.content.name}
                      </span>
                      <span class="mt-0.5 block text-xs text-ink-muted">
                        {host(entry().current.content.endpoint)}
                      </span>
                      <span class="mt-1 line-clamp-2 text-ink-muted">
                        {entry().current.content.description}
                      </span>
                    </button>
                    <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
                      <span
                        class="flex items-center gap-1 data-[enabled=true]:text-river-deep"
                        data-enabled={enabled(entry())}
                      >
                        <Icon name="link" />
                        {t(
                          enabled(entry()) ? "common.enabled" : "settingsOps.skillsAvailabilityOff",
                        )}
                      </span>
                      <span>{scopeLabel(entry().scope)}</span>
                      <span>{authLabel(entry().current.content.authType)}</span>
                    </div>
                  </article>
                )}
              </For>
            </section>
            <Show when={view() && !entries().length}>
              <Show when={search()}>
                <p class="py-4">{t("mcpLibrary.empty")}</p>
              </Show>
              <section class="mt-6 border-t border-line-subtle pt-4">
                <h3 class="mb-4">{t("mcpLibrary.recommended")}</h3>
                <div class={GRID}>
                  <For each={recommendedMCPs}>
                    {(preset) => (
                      <button
                        type="button"
                        class="group block min-w-0 border-0 bg-transparent p-0 text-left font-normal"
                        onClick={() => edit(preset)}
                      >
                        <Cover src={mcpCover("", preset.provider)} />
                        <span class="mt-2 block text-md font-semibold group-hover:text-river-deep group-hover:underline">
                          {preset.provider === "custom" ? t("mcpLibrary.custom") : preset.name}
                        </span>
                        <span class="mt-0.5 block text-xs text-ink-muted">
                          {host(preset.endpoint)}
                        </span>
                        <span class="mt-1 block text-sm text-ink-muted">
                          {starterDescription(preset.provider)}
                        </span>
                      </button>
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </>
        }
      >
        <Match when={editor()}>
          {(draft) => (
            <MCPEditor
              initial={draft().initial}
              entry={draft().entry}
              scope={currentScope()}
              projectId={p.projectId}
              capabilities={view() ?? { canManageProject: false, canManageSystem: false }}
              onCancel={() => setScreen({ kind: "gallery" })}
              onSaved={(id, savedScope) => {
                setScope(savedScope);
                setScreen({ kind: "detail", id });
                void query.reload();
              }}
            />
          )}
        </Match>
        <Match when={selected()}>
          {(entry) => (
            <section
              class="mcp-detail [overflow-wrap:anywhere]"
              aria-label={entry().current.content.name}
            >
              <Back disabled={action.busy()} onClick={() => setScreen({ kind: "gallery" })} />
              <header class="my-6 grid grid-cols-[210px_minmax(0,1fr)] items-center gap-6 @max-[440px]/skill-library:grid-cols-[minmax(0,1fr)]">
                <Cover src={entry().cover} />
                <div>
                  <h3 class="text-2xl!">{entry().current.content.name}</h3>
                  <p class="mt-3 text-ink-muted">{entry().current.content.description}</p>
                  <p class="mt-3 text-xs text-ink-muted">
                    {scopeLabel(entry().scope)} · {entry().current.content.key}
                  </p>
                  <Show when={entry().editable}>
                    <div class="mt-3 flex flex-wrap gap-2">
                      <Button
                        variant="quiet"
                        size="sm"
                        disabled={action.busy()}
                        onClick={() => edit(entry().current.content, entry())}
                      >
                        {t("common.edit")}
                      </Button>
                      <Show
                        when={confirmDeleteId() === entry().id}
                        fallback={
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={action.busy()}
                            onClick={() => setConfirmDeleteId(entry().id)}
                          >
                            {t("mcpLibrary.delete")}
                          </Button>
                        }
                      >
                        <div class="flex flex-wrap items-center gap-2">
                          <span class="text-xs text-ink-muted">
                            {t("mcpLibrary.confirmDelete")}
                          </span>
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={action.busy()}
                            onClick={() => {
                              setConfirmDeleteId(undefined);
                              void mutate(async () => {
                                await rpc.deleteMCPDefinition({
                                  libraryId: entry().id,
                                  ...(p.projectId ? { projectId: p.projectId } : {}),
                                });
                                setScreen({ kind: "gallery" });
                              });
                            }}
                          >
                            {t("mcpLibrary.delete")}
                          </Button>
                          <Button
                            variant="quiet"
                            size="sm"
                            disabled={action.busy()}
                            onClick={() => setConfirmDeleteId(undefined)}
                          >
                            {t("common.cancel")}
                          </Button>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </div>
              </header>
              <div class="mx-auto grid max-w-[65ch] gap-5">
                <section class="grid gap-3 border-t border-line-subtle pt-4">
                  <h4>{t("mcpLibrary.endpoint")}</h4>
                  <p class="text-ink-muted">{entry().current.content.endpoint}</p>
                  <p class="text-xs text-ink-muted">
                    {authLabel(entry().current.content.authType)} ·{" "}
                    {t(entry().hasSecret ? "mcpLibrary.savedSecret" : "mcpLibrary.noSecret")}
                  </p>
                  <Button
                    variant="quiet"
                    size="md"
                    class="justify-self-start"
                    disabled={action.busy()}
                    onClick={() => {
                      const id = entry().id;
                      void action.run(async () => {
                        const result = await rpc.testMCPConnection({
                          libraryId: id,
                          ...(p.projectId ? { projectId: p.projectId } : {}),
                        });
                        setPreview({ id, tools: result.tools });
                      });
                    }}
                  >
                    {t("mcpLibrary.test")}
                  </Button>
                </section>
                <section class="border-t border-line-subtle pt-4">
                  <h4>{t("settingsOps.skillsAvailableIn")}</h4>
                  <Show when={currentScope() !== "system" && !p.projectId}>
                    <p class="mt-2 text-ink-muted">{t("settingsOps.skillsSelectProjectHint")}</p>
                  </Show>
                  <For each={entry().current.content.roles}>
                    {(role) => (
                      <div class="mt-3 grid gap-1">
                        <span class="text-sm font-medium">{roleLabel(role)}</span>
                        <ChoiceSelect
                          aria-label={`${entry().current.content.name} · ${roleLabel(role)}`}
                          value={choice(entry(), role)?.state ?? "inherit"}
                          disabled={action.busy() || (currentScope() !== "system" && !p.projectId)}
                          options={[
                            { value: "inherit", label: t("mcpLibrary.inherit") },
                            { value: "enable", label: t("settingsOps.optionEnable") },
                            { value: "disable", label: t("settingsOps.optionDisable") },
                          ]}
                          onChange={(state) =>
                            void mutate(() =>
                              rpc.chooseMCP({
                                libraryId: entry().id,
                                scope: currentScope(),
                                role,
                                state: state as LibraryChoice["state"],
                                ...(p.projectId ? { projectId: p.projectId } : {}),
                              }),
                            )
                          }
                        />
                      </div>
                    )}
                  </For>
                </section>
                <Show when={preview()?.id === entry().id ? preview() : undefined}>
                  {(result) => (
                    <section class="border-t border-line-subtle pt-4">
                      <h4 class="tabular-nums">
                        {t("mcpLibrary.tools", { count: result().tools.length })}
                      </h4>
                      <ul class="mt-3 divide-y divide-line-subtle">
                        <For each={result().tools}>
                          {(name) => <li class="py-2 text-sm">{name}</li>}
                        </For>
                      </ul>
                    </section>
                  )}
                </Show>
              </div>
            </section>
          )}
        </Match>
      </Switch>
      <Show when={action.error() || query.error()}>
        <div class="mt-4 flex flex-wrap gap-3">
          <p role="alert" class="text-danger">
            {action.error() || query.error()}
          </p>
          <Button
            variant="quiet"
            size="sm"
            disabled={action.busy() || query.loading()}
            onClick={() => {
              action.clearError();
              void query.reload();
            }}
          >
            {t("common.retryLoading")}
          </Button>
        </div>
      </Show>
      <p role="status" class="mt-3 text-xs text-ink-muted">
        {query.loading() ? t("common.loading") : action.notice()}
      </p>
    </div>
  );
}
