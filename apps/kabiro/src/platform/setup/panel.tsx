import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import {
  type GitHostingProvider,
  type ProjectImportProbeResult,
  type ProjectSetupFields,
  type ProjectSetupView,
  parseGitRepositoryURL,
} from "#domain/project";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { createChangeEffect } from "../../shared/change-effect";
import { rpc } from "../rpc/client";

const slugify = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const emptyFields = (kind: "starter" | "import" = "starter"): ProjectSetupFields => ({
  name: "",
  slug: "",
  kind,
  sourceURL: "",
  autoSetup: true,
});

const FIELD_CLS =
  "w-full rounded-md border border-line-default bg-input px-3 py-2 text-sm text-ink transition-colors focus:border-river-deep";
const LABEL_CLS = "grid gap-1.5 text-xs font-medium text-ink-muted";

const PROVIDER_LABELS: Record<GitHostingProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  "azure-devops": "Azure DevOps",
  bitbucket: "Bitbucket",
  git: "Git",
};

const PROVIDER_ICONS: Record<GitHostingProvider, IconName> = {
  github: "github",
  gitlab: "gitlab",
  "azure-devops": "azure-devops",
  bitbucket: "bitbucket",
  git: "git",
};

const PROVIDER_SCOPE_KEYS = {
  github: "settingsCore.setupTokenScopeGithub",
  gitlab: "settingsCore.setupTokenScopeGitlab",
  "azure-devops": "settingsCore.setupTokenScopeAzure",
  bitbucket: "settingsCore.setupTokenScopeBitbucket",
  git: "settingsCore.setupTokenScopeGeneric",
} as const;

type ProjectSetupInteraction = {
  visible: () => boolean;
  initialKind?: () => "starter" | "import";
  pending: () => boolean;
  error: () => string;
  setError: (value: string) => void;
  show: (next: boolean) => void;
  open: (kind?: "starter" | "import") => void;
  clear: () => void;
  create: (
    fields: ProjectSetupFields,
    token: string | undefined,
  ) => Promise<ProjectSetupView | undefined>;
};

export function ProjectSetupPanel(props: {
  setup: ProjectSetupInteraction;
  onProject(projectID: string, setupTicketID?: string): void;
  onCancel?: (() => void) | undefined;
}) {
  const [fields, setFields] = createSignal<ProjectSetupFields>(
    emptyFields(props.setup.initialKind?.() ?? "starter"),
  );
  const [nameTouched, setNameTouched] = createSignal(false);
  const [slugTouched, setSlugTouched] = createSignal(false);
  const [editingDetails, setEditingDetails] = createSignal(false);
  const [tokenOpen, setTokenOpen] = createSignal(false);
  const [tokenValue, setTokenValue] = createSignal("");
  const [probing, setProbing] = createSignal(false);
  const [allowingHost, setAllowingHost] = createSignal(false);
  const [probe, setProbe] = createSignal<ProjectImportProbeResult | undefined>();
  const [probeCheckedWithToken, setProbeCheckedWithToken] = createSignal(false);
  let probeSeq = 0;
  let probeAbort: AbortController | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let boundDestination = "";

  const cancelProbe = () => {
    probeSeq += 1;
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
    }
    probeAbort?.abort();
    probeAbort = undefined;
    setProbing(false);
  };
  onCleanup(cancelProbe);

  createChangeEffect(
    () => props.setup.initialKind?.(),
    (kind) => {
      if (!kind || props.setup.pending()) return;
      setFields((cur) => (cur.kind === kind ? cur : { ...cur, kind }));
    },
  );

  const parsedURL = createMemo(() =>
    fields().kind === "import" ? parseGitRepositoryURL(fields().sourceURL) : null,
  );
  const provider = createMemo<GitHostingProvider>(() => parsedURL()?.provider ?? "git");
  const showTokenCard = createMemo(
    () =>
      fields().kind === "import" &&
      (tokenOpen() ||
        probe()?.status === "auth-required" ||
        probe()?.status === "authenticated" ||
        Boolean(tokenValue().trim())),
  );

  const clearProbeAndToken = () => {
    cancelProbe();
    boundDestination = "";
    setTokenValue("");
    setTokenOpen(false);
    setProbe(undefined);
    setProbeCheckedWithToken(false);
  };

  const update = (change: Partial<ProjectSetupFields>) => {
    if (props.setup.pending()) return;
    props.setup.setError("");
    if (change.kind && change.kind !== "import") clearProbeAndToken();
    setFields((cur) => ({ ...cur, ...change }));
  };

  const reset = () => {
    clearProbeAndToken();
    setNameTouched(false);
    setSlugTouched(false);
    setEditingDetails(false);
    setFields(emptyFields(props.setup.initialKind?.() ?? "starter"));
    props.setup.clear();
  };

  async function runProbe(urlOverride?: string, tokenOverride?: string) {
    const rawURL = (urlOverride ?? fields().sourceURL).trim();
    const parsed = parseGitRepositoryURL(rawURL);
    cancelProbe();
    if (!parsed) {
      setProbe(undefined);
      setProbeCheckedWithToken(false);
      return;
    }
    const seq = probeSeq;
    const controller = new AbortController();
    probeAbort = controller;
    const tok = (tokenOverride ?? tokenValue()).trim() || undefined;
    setProbing(true);
    try {
      const result = await rpc.probeImportRepository(
        {
          sourceURL: parsed.normalizedURL,
          ...(tok ? { importToken: tok } : {}),
        },
        controller.signal,
      );
      if (seq !== probeSeq || controller.signal.aborted) return;
      setProbe(result);
      setProbeCheckedWithToken(Boolean(tok));
      if (result.status === "auth-required") setTokenOpen(true);
    } catch {
      if (seq === probeSeq && !controller.signal.aborted) setProbe(undefined);
    } finally {
      if (seq === probeSeq) setProbing(false);
    }
  }

  async function allowUnapprovedHost(origin: string) {
    if (!origin || allowingHost()) return;
    setAllowingHost(true);
    props.setup.setError("");
    try {
      const current = await rpc.getGitImportHosts();
      await rpc.saveGitImportHosts({ origins: [...current.custom, origin] });
      await runProbe();
    } catch {
      props.setup.setError(t("settingsCore.setupUnavailable"));
    } finally {
      setAllowingHost(false);
    }
  }

  const handleURLChange = (sourceURL: string) => {
    cancelProbe();
    const parsed = parseGitRepositoryURL(sourceURL);
    const nextDestination = parsed ? `${parsed.origin}/${parsed.repoPath}` : "";
    if (boundDestination && nextDestination !== boundDestination) {
      setTokenValue("");
      setTokenOpen(false);
    }
    boundDestination = nextDestination;
    const patch: Partial<ProjectSetupFields> = { sourceURL };
    if (parsed) {
      if (!nameTouched() && parsed.suggestedName) patch.name = parsed.suggestedName;
      if (!slugTouched() && parsed.suggestedSlug) patch.slug = parsed.suggestedSlug;
    }
    setProbe(undefined);
    setProbeCheckedWithToken(false);
    update(patch);
    if (parsed) {
      probeTimer = setTimeout(() => {
        probeTimer = undefined;
        void runProbe(parsed.normalizedURL);
      }, 350);
    }
  };

  const compactImportDetails = createMemo(
    () =>
      fields().kind === "import" &&
      Boolean(parsedURL() && fields().name.trim() && fields().slug.trim()) &&
      !editingDetails() &&
      !nameTouched() &&
      !slugTouched(),
  );

  const handleTokenChange = (nextToken: string) => {
    cancelProbe();
    setProbe(undefined);
    setProbeCheckedWithToken(false);
    setTokenValue(nextToken);
  };

  const showAuthError = () =>
    Boolean(
      probe()?.message &&
        (probe()?.status === "not-found" ||
          probe()?.status === "unreachable" ||
          (probe()?.status === "auth-required" && probeCheckedWithToken())),
    );

  return (
    <section
      class="project-setup-panel -mx-1 flex-1 overflow-auto px-1 py-0.5"
      aria-label={t("common.projectSetup")}
    >
      <Show when={props.setup.error()}>
        <p class="form-error mb-3" role="alert">
          {props.setup.error()}
        </p>
      </Show>
      <form
        class="setup-form grid gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          const cur = fields();
          const tok = cur.kind === "import" ? tokenValue().trim() || undefined : undefined;
          const normalized =
            cur.kind === "import"
              ? (parseGitRepositoryURL(cur.sourceURL)?.normalizedURL ?? cur.sourceURL)
              : "";
          const created = await props.setup.create(
            cur.kind === "import" ? { ...cur, sourceURL: normalized, autoSetup: true } : cur,
            tok,
          );
          if (created) {
            reset();
            props.onProject(
              created.projectID,
              created.setupStarted ? created.setupTicketID : undefined,
            );
          }
        }}
      >
        <ToggleGroup
          class="setup-choice settings-segmented m-0 inline-flex! max-w-full min-w-0 flex-row! flex-wrap items-center gap-0.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] p-1"
          aria-label={t("settingsCore.setupProjectSourceAria")}
          deselectable={false}
          value={[fields().kind]}
          disabled={props.setup.pending()}
          onValueChange={([next]) =>
            (next === "starter" || next === "import") && update({ kind: next })
          }
        >
          <For
            each={
              [
                ["import", "settingsCore.setupKindImportLabel", "git-branch"],
                ["starter", "settingsCore.setupKindStarterLabel", "plus"],
              ] as const
            }
            keyed={([kind]) => kind}
          >
            {(choice) => (
              <Toggle
                value={choice()[0]}
                class="settings-segment inline-flex min-h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-pill border-0 bg-transparent px-3 py-1 font-sans text-xs font-medium leading-[1.25] whitespace-nowrap text-ink-muted shadow-none transition-[background-color,color,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-disabled:not-data-[active=true]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-disabled:not-data-[active=true]:text-ink aria-pressed:bg-segment-active aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-segment-active data-[active=true]:bg-segment-active data-[active=true]:font-semibold data-[active=true]:text-ink data-[active=true]:shadow-segment-active pointer-coarse:min-h-9 pointer-coarse:px-3 [&_svg]:size-3.5"
                data-active={fields().kind === choice()[0] ? "true" : "false"}
                disabled={props.setup.pending()}
              >
                <Icon name={choice()[2]} />
                {t(choice()[1])}
              </Toggle>
            )}
          </For>
        </ToggleGroup>

        <Show when={fields().kind === "import"}>
          <div class="grid gap-3">
            <label class={LABEL_CLS}>
              <span class="flex items-center justify-between gap-2">
                <span>{t("settingsCore.setupGitUrlLabel")}</span>
                <Show when={probing()}>
                  <span class="font-normal text-ink-faint" role="status">
                    {t("settingsCore.setupProbeChecking")}
                  </span>
                </Show>
                <Show when={!probing() && probe()?.status === "public"}>
                  <span class="inline-flex items-center gap-1 font-medium text-river-deep [&_svg]:size-3">
                    <Icon name="check" />
                    {t("settingsCore.setupProbePublic")}
                    <Show when={probe()?.defaultBranch}>
                      {(branch) => <span class="font-mono text-ink-muted">· {branch()}</span>}
                    </Show>
                  </span>
                </Show>
              </span>
              <div class="relative flex items-center">
                <span
                  class="pointer-events-none absolute left-3 inline-flex size-4 items-center justify-center text-ink-muted"
                  aria-hidden="true"
                >
                  <Icon name={PROVIDER_ICONS[provider()]} />
                </span>
                <Input
                  class={`${FIELD_CLS} pl-9`}
                  disabled={props.setup.pending()}
                  required
                  type="text"
                  inputmode="url"
                  placeholder="https://github.com/team/project"
                  value={fields().sourceURL}
                  onValueChange={handleURLChange}
                  onBlur={(ev) => {
                    const next = ev.relatedTarget;
                    if (next instanceof HTMLButtonElement && next.type === "submit") return;
                    void runProbe();
                  }}
                />
              </div>
            </label>

            <Show when={probe()?.status === "host-not-allowed"}>
              <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-default bg-subpane px-3 py-2 text-xs">
                <span class="text-ink">{probe()?.message}</span>
                <Show when={probe()?.origin}>
                  {(origin) => (
                    <Button
                      variant="quiet"
                      size="sm"
                      disabled={allowingHost() || props.setup.pending()}
                      onClick={() => void allowUnapprovedHost(origin())}
                    >
                      {allowingHost()
                        ? t("settingsCore.setupAllowingHost")
                        : t("settingsCore.setupAllowHost", { origin: origin() })}
                    </Button>
                  )}
                </Show>
              </div>
            </Show>

            <Show when={!showTokenCard() && probe()?.status !== "host-not-allowed"}>
              <button
                type="button"
                class="justify-self-start cursor-pointer border-0 bg-transparent p-0 text-xs text-ink-muted transition-colors hover:text-ink"
                onClick={() => setTokenOpen(true)}
              >
                {t("settingsCore.setupPrivateRepoToggle")}
              </button>
            </Show>

            <Show when={showTokenCard()}>
              <div class="grid gap-2 rounded-md border border-line-subtle bg-subpane/80 p-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink">
                    <span class="inline-flex size-3.5 items-center justify-center text-ink-muted">
                      <Icon name={PROVIDER_ICONS[provider()]} />
                    </span>
                    {t("settingsCore.setupAccessTokenLabel")}
                  </span>
                  <Show when={parsedURL()?.tokenURL}>
                    {(tokenURL) => (
                      <a
                        href={tokenURL()}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="inline-flex min-h-7 items-center gap-1.5 rounded-pill border border-line-default bg-input px-3 py-1 text-xs font-medium text-ink transition-colors hover:border-river-deep hover:text-river-deep [&_svg]:size-3.5"
                      >
                        {t("settingsCore.setupCreateTokenOn", {
                          provider: PROVIDER_LABELS[provider()],
                        })}
                        <Icon name="external" />
                      </a>
                    )}
                  </Show>
                </div>
                <div class="flex items-center gap-2">
                  <Input
                    aria-label={t("settingsCore.setupAccessTokenLabel")}
                    class={`${FIELD_CLS} flex-1 py-1.5`}
                    type="password"
                    autocomplete="off"
                    placeholder={t("settingsCore.setupAccessTokenPlaceholder")}
                    disabled={props.setup.pending()}
                    value={tokenValue()}
                    onValueChange={handleTokenChange}
                  />
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={probing() || !parsedURL() || !tokenValue().trim()}
                    onClick={() => void runProbe()}
                  >
                    {t("settingsCore.setupProbeVerify")}
                  </Button>
                </div>
                <Show
                  when={probe()?.status === "authenticated"}
                  fallback={
                    <Show
                      when={showAuthError()}
                      fallback={
                        <p class="m-0 text-xs text-ink-muted">
                          {t(PROVIDER_SCOPE_KEYS[provider()])}
                        </p>
                      }
                    >
                      <p class="m-0 text-xs text-danger" role="alert">
                        {probe()?.message}
                      </p>
                    </Show>
                  }
                >
                  <p class="m-0 inline-flex items-center gap-1.5 text-xs font-medium text-river-deep [&_svg]:size-3.5">
                    <Icon name="check" />
                    {t("settingsCore.setupProbeAuthenticated")}
                    <Show when={probe()?.defaultBranch}>
                      {(branch) => (
                        <span class="font-mono font-normal text-ink-muted">· {branch()}</span>
                      )}
                    </Show>
                  </p>
                </Show>
              </div>
            </Show>
          </div>
        </Show>

        <Show
          when={!compactImportDetails()}
          fallback={
            <div class="flex items-center justify-between gap-2 rounded-md border border-line-subtle bg-subpane/60 px-3 py-2 text-xs">
              <span class="min-w-0 truncate text-ink">
                <strong class="font-medium">{fields().name}</strong>
                <span class="mx-1.5 text-ink-faint">·</span>
                <span class="font-mono text-ink-muted">{fields().slug}</span>
              </span>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-ink-muted hover:text-ink"
                disabled={props.setup.pending()}
                onClick={() => setEditingDetails(true)}
              >
                {t("settingsCore.setupEditDetails")}
              </button>
            </div>
          }
        >
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label class={LABEL_CLS}>
              {t("settingsCore.setupProjectNameLabel")}
              <Input
                class={FIELD_CLS}
                disabled={props.setup.pending()}
                required
                maxlength={200}
                value={fields().name}
                onValueChange={(name) => {
                  setNameTouched(Boolean(name.trim()));
                  const prior = fields();
                  update({
                    name,
                    ...(!slugTouched() && (!prior.slug || prior.slug === slugify(prior.name))
                      ? { slug: slugify(name).slice(0, 63) }
                      : {}),
                  });
                }}
              />
            </label>
            <label class={LABEL_CLS}>
              {t("settingsCore.setupRepoNameLabel")}
              <Input
                class={`${FIELD_CLS} font-mono`}
                disabled={props.setup.pending()}
                required
                pattern="[a-z](?:[a-z0-9]|-){1,62}"
                value={fields().slug}
                onValueChange={(slug) => {
                  setSlugTouched(Boolean(slug.trim()));
                  update({ slug });
                }}
              />
            </label>
          </div>
        </Show>

        <Show when={fields().kind === "starter"}>
          <p class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
            {t("settingsCore.setupStarterNote")}
          </p>
        </Show>

        <div class="setup-submit flex flex-wrap items-center justify-end gap-3 border-t border-line-subtle pt-3">
          <div class="flex items-center gap-2">
            <Show when={props.onCancel}>
              {(cancel) => (
                <Button
                  variant="quiet"
                  size="md"
                  disabled={props.setup.pending()}
                  onClick={() => cancel()()}
                >
                  {t("common.cancel")}
                </Button>
              )}
            </Show>
            <Button variant="primary" size="md" type="submit" disabled={props.setup.pending()}>
              {t(
                props.setup.pending()
                  ? "common.saving"
                  : fields().kind === "import"
                    ? "settingsCore.setupImportProject"
                    : "settingsCore.setupCreateProject",
              )}
            </Button>
          </div>
        </div>
      </form>
    </section>
  );
}
