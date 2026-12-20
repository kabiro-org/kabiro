import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCardSkeleton,
  SettingsConfirmInline,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { createSettingsAction } from "../../shared/settings-action";
import {
  createAccount,
  endAccountSessions,
  getAccounts,
  getProjectMembers,
  getSecurityPolicy,
  removeProjectMember,
  saveProjectMember,
  setAccountAccess,
} from "../server-functions/platform";
import { memberInput } from "./contracts";

type Member = Awaited<ReturnType<typeof getProjectMembers>>["members"][number];
type AccessScope = { readonly projectID: string | undefined; readonly systemManager: boolean };
type AccessUiState =
  | { kind: "idle" | "add-account" | "add-member" }
  | { kind: "remove-member"; id: string }
  | { kind: "account-action"; id: string; action: "disable" | "sessions" };

const roleOptions = () => [
  { value: "developer", label: t("common.roleDeveloper") },
  { value: "product-contributor", label: t("settingsCore.accessRoleContributor") },
];

const LIST_CLASS =
  "access-list list-none p-0 m-0 border-y border-line-subtle bg-transparent [&>li+li]:border-t [&>li+li]:border-line-subtle";
const FORM_PANEL_CLASS =
  "grid gap-3! rounded-sm border border-line-subtle bg-subpane p-4 mb-3 min-w-0";
const ROW_CLASS =
  "flex items-center flex-wrap gap-y-2 gap-x-3 py-3 px-2 transition-colors duration-[var(--duration-fast)] ease-standard hover:bg-row-hover";

const PersonSummary = (p: { name: string; email: string }) => (
  <div class="access-person flex-1 min-w-0 max-[480px]:basis-full">
    <strong class="block wrap-anywhere text-sm font-medium">{p.name}</strong>
    <span class="block wrap-anywhere text-ink-muted text-xs">{p.email}</span>
  </div>
);

const SectionHeader = (p: {
  title: string;
  description: string;
  showAdd: boolean;
  addLabel: string;
  busy: boolean;
  onAdd: () => void;
  fallback?: JSX.Element;
}) => (
  <div class="settings-section-header">
    <div>
      <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">{p.title}</h3>
      <p>{p.description}</p>
    </div>
    <Show when={p.showAdd} fallback={p.fallback}>
      <div class="settings-section-actions">
        <button type="button" class="primary-button" disabled={p.busy} onClick={p.onAdd}>
          {p.addLabel}
        </button>
      </div>
    </Show>
  </div>
);

const FormActions = (p: { busy: boolean; submitLabel: string; onCancel: () => void }) => (
  <div class="control-actions">
    <button type="button" class="quiet-button" disabled={p.busy} onClick={p.onCancel}>
      {t("common.cancel")}
    </button>
    <button type="submit" class="primary-button" disabled={p.busy}>
      {p.submitLabel}
    </button>
  </div>
);

function AccountActions(props: {
  name: string;
  disabled: boolean;
  busy: boolean;
  protectedReason?: string | undefined;
  onSessions(): void;
  onDisable(): void;
  onEnable(): void;
}) {
  const reasonID = `account-actions-reason-${createUniqueId()}`;
  const label = () => t("settingsCore.accessActionsFor", { name: props.name });
  const locked = () => !props.disabled && Boolean(props.protectedReason);
  return (
    <div class="access-account-actions relative ml-auto">
      <Menu>
        <MenuTrigger class="bare-icon size-8 p-1! pointer-coarse:size-11" aria-label={label()}>
          <Icon name="more" />
        </MenuTrigger>
        <MenuContent
          class="access-account-menu w-[min(17rem,calc(100vw-var(--space-12)))] gap-1"
          align="end"
          aria-label={label()}
        >
          <MenuItem value="sessions" disabled={props.busy} onSelect={props.onSessions}>
            <MenuItemIcon>
              <Icon name="close" />
            </MenuItemIcon>
            <span>{t("settingsCore.accessEndBrowserSessions")}</span>
          </MenuItem>
          <MenuItem
            value="toggle-enabled"
            disabled={props.busy || locked()}
            aria-describedby={locked() ? reasonID : undefined}
            onSelect={() => (props.disabled ? props.onEnable() : props.onDisable())}
          >
            <MenuItemIcon>
              <Icon name={props.disabled ? "check" : "stop"} />
            </MenuItemIcon>
            <span>
              {t(
                props.disabled
                  ? "settingsCore.accessEnableAccount"
                  : "settingsCore.accessDisableAccount",
              )}
            </span>
          </MenuItem>
          <Show when={locked()}>
            <small id={reasonID} class="px-3 pt-0 pb-2 text-ink-muted text-xs">
              {props.protectedReason}
            </small>
          </Show>
        </MenuContent>
      </Menu>
    </div>
  );
}

export function AccessSettings(props: {
  userID?: string | undefined;
  systemManager: boolean;
  project?: { id: string; name: string } | undefined;
}) {
  const scope = createMemo<AccessScope>(() => ({
    projectID: props.project?.id,
    systemManager: props.systemManager,
  }));
  const query = createAsyncRead({
    scope,
    fetch: async ({ projectID, systemManager }, signal) => {
      const opts = signal ? { signal } : {};
      const [m, u, p] = await Promise.all([
        projectID
          ? getProjectMembers({ data: projectID, ...opts })
          : Promise.resolve({ members: [] }),
        systemManager && !projectID ? getAccounts({ ...opts }) : Promise.resolve({ users: [] }),
        getSecurityPolicy({ ...opts }),
      ]);
      return { members: m.members, users: u.users, companySignIn: p.companySignIn };
    },
    fallbackError: t("settingsCore.accessLoadFailed"),
  });
  const settingsAction = createSettingsAction({
    fallbackError: t("settingsCore.accessUpdateFailed"),
    scope,
  });
  const [ui, setUi] = createSignal<AccessUiState>((): AccessUiState => {
    scope();
    return { kind: "idle" };
  });
  const [inviteRole, setInviteRole] = createSignal("developer");
  const busy = () => settingsAction.busy() || query.loading();
  const error = () => settingsAction.error() || query.error();
  const act = (op: () => Promise<void>) => (busy() ? Promise.resolve() : settingsAction.run(op));
  const setForm = (kind: "idle" | "add-account" | "add-member") => {
    settingsAction.clearError();
    setUi({ kind });
  };

  async function finishAction(message: string, closeUi = false) {
    if (closeUi && !settingsAction.disposed()) setUi({ kind: "idle" });
    await query.reload();
    if (!settingsAction.disposed() && !query.error()) settingsAction.setNotice(message);
  }

  async function setMember(email: string, role: Member["role"], manageProject = false) {
    const projectID = props.project?.id;
    if (!projectID) return;
    await saveProjectMember({ data: { id: projectID, input: { email, role, manageProject } } });
    await finishAction(t("settingsCore.accessProjectSaved"));
  }

  const runAccountChange = (uid: string, kind: "access" | "sessions", disabled = true) =>
    act(async () => {
      await (kind === "access"
        ? setAccountAccess({ data: { id: uid, input: disabled } })
        : endAccountSessions({ data: uid }));
      await finishAction(
        t(
          kind === "sessions"
            ? "settingsCore.accessSessionsEnded"
            : disabled
              ? "settingsCore.accessAccountDisabled"
              : "settingsCore.accessAccountEnabled",
        ),
        true,
      );
    });

  const members = () => query.data()?.members ?? [];
  const users = () => query.data()?.users ?? [];
  const companySignIn = () => query.data()?.companySignIn ?? false;
  const inAddForm = () => ui().kind === "add-account" || ui().kind === "add-member";

  return (
    <section
      class="access-settings"
      aria-label={t(props.project ? "settingsCore.navMembers" : "settingsCore.navAccounts")}
    >
      <div
        class="model-settings-body access-settings-body grid gap-5"
        aria-busy={busy() ? "true" : "false"}
      >
        <Show when={props.systemManager && !props.project}>
          <section
            class="settings-section"
            aria-label={t("settingsCore.accessManagedAccountsTitle")}
          >
            <SectionHeader
              title={t("settingsCore.accessManagedAccountsTitle")}
              description={t("settingsCore.accessManagedAccountsDescription")}
              showAdd={!companySignIn() && ui().kind !== "add-account"}
              addLabel={t("settingsCore.accessAddAccount")}
              busy={busy()}
              onAdd={() => setForm("add-account")}
              fallback={
                <Show when={companySignIn()}>
                  <p class="model-settings-note">{t("settingsCore.accessDirectoryManagedNote")}</p>
                </Show>
              }
            />
            <Show when={ui().kind === "add-account" && !companySignIn()}>
              <form
                class={FORM_PANEL_CLASS}
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const fd = new FormData(form);
                  void act(async () => {
                    await createAccount({
                      data: {
                        name: String(fd.get("name") ?? ""),
                        email: String(fd.get("email") ?? ""),
                        password: String(fd.get("password") ?? ""),
                      },
                    });
                    if (settingsAction.disposed()) return;
                    form.reset();
                    await finishAction(t("settingsCore.accessAccountCreated"), true);
                  });
                }}
              >
                <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
                  {(
                    [
                      ["name", "common.name", "text", 200],
                      ["email", "common.email", "email", 320],
                    ] as const
                  ).map(([field, labelKey, type, maxlength]) => (
                    <SettingsField for={`account-${field}`} label={t(labelKey)}>
                      <Input
                        id={`account-${field}`}
                        name={field}
                        type={type}
                        required
                        maxlength={maxlength}
                        autocomplete={field}
                        disabled={busy()}
                      />
                    </SettingsField>
                  ))}
                </div>
                <SettingsField
                  for="account-password"
                  label={t("settingsCore.accessInitialPasswordLabel")}
                  hint={t("settingsCore.accessInitialPasswordHint")}
                >
                  <Input
                    id="account-password"
                    name="password"
                    type="password"
                    required
                    minlength={12}
                    maxlength={128}
                    autocomplete="new-password"
                    disabled={busy()}
                  />
                </SettingsField>
                <Show when={error()}>
                  <p role="alert" class="m-0 text-sm text-danger">
                    {error()}
                  </p>
                </Show>
                <FormActions
                  busy={busy()}
                  submitLabel={t("settingsCore.accessCreateAccount")}
                  onCancel={() => setForm("idle")}
                />
              </form>
            </Show>
            <Show
              when={!query.loading() || users().length > 0}
              fallback={<SettingsCardSkeleton rows={3} label={t("common.loading")} />}
            >
              <Show
                when={users().length > 0}
                fallback={
                  <p class="model-settings-note m-0">{t("settingsCore.accessNoAccounts")}</p>
                }
              >
                <ul class={LIST_CLASS}>
                  <For each={users()} keyed={(user) => user.id}>
                    {(user) => {
                      const pendingAction = () => {
                        const cur = ui();
                        return cur.kind === "account-action" && cur.id === user().id
                          ? cur.action
                          : undefined;
                      };
                      return (
                        <li class={ROW_CLASS}>
                          <PersonSummary name={user().name} email={user().email} />
                          <small class="text-ink-muted text-xs">
                            {t(
                              user().disabled
                                ? "common.disabled"
                                : user().systemManager
                                  ? "settingsCore.accessStatusSystemManager"
                                  : "common.account",
                            )}
                          </small>
                          <Show
                            when={pendingAction()}
                            fallback={
                              <AccountActions
                                name={user().name}
                                disabled={user().disabled}
                                busy={busy()}
                                protectedReason={
                                  user().id === props.userID
                                    ? t("settingsCore.accessProtectedOwnAccount")
                                    : user().emergency
                                      ? t("settingsCore.accessProtectedEmergencyAdmin")
                                      : undefined
                                }
                                onSessions={() =>
                                  setUi({
                                    kind: "account-action",
                                    id: user().id,
                                    action: "sessions",
                                  })
                                }
                                onDisable={() =>
                                  setUi({
                                    kind: "account-action",
                                    id: user().id,
                                    action: "disable",
                                  })
                                }
                                onEnable={() => void runAccountChange(user().id, "access", false)}
                              />
                            }
                          >
                            {(kind) => (
                              <SettingsConfirmInline
                                prompt={t(
                                  kind() === "disable"
                                    ? "settingsCore.accessConfirmDisable"
                                    : "settingsCore.accessConfirmEndSessions",
                                )}
                                cancelLabel={t("common.keepAccess")}
                                confirmLabel={t("common.confirm")}
                                disabled={busy()}
                                onCancel={() => setUi({ kind: "idle" })}
                                onConfirm={() =>
                                  void runAccountChange(
                                    user().id,
                                    kind() === "disable" ? "access" : "sessions",
                                  )
                                }
                              />
                            )}
                          </Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </Show>
          </section>
        </Show>
        <Show when={props.project}>
          <section
            class="settings-section"
            aria-label={t("settingsCore.accessProjectMembershipAria")}
          >
            <SectionHeader
              title={t("common.projectMembers")}
              description={t("settingsCore.accessProjectMembersDescription")}
              showAdd={ui().kind !== "add-member"}
              addLabel={t("settingsCore.accessAddMember")}
              busy={busy()}
              onAdd={() => setForm("add-member")}
            />
            <Show when={ui().kind === "add-member"}>
              <form
                class={["access-add-member", FORM_PANEL_CLASS]}
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const fd = new FormData(form);
                  void act(async () => {
                    await setMember(
                      memberInput.shape.email.parse(fd.get("email")),
                      memberInput.shape.role.parse(fd.get("role")),
                      fd.get("manageProject") === "on",
                    );
                    if (!settingsAction.disposed()) {
                      form.reset();
                      setUi({ kind: "idle" });
                    }
                  });
                }}
              >
                <div class="grid grid-cols-[minmax(0,1.2fr)_minmax(10rem,0.8fr)] gap-3 max-[640px]:grid-cols-1">
                  <SettingsField
                    for="member-email"
                    label={t("settingsCore.accessMemberEmailLabel")}
                  >
                    <Input
                      id="member-email"
                      name="email"
                      type="email"
                      required
                      autocomplete="email"
                      placeholder={t("settingsCore.accessMemberEmailPlaceholder")}
                      disabled={busy()}
                    />
                  </SettingsField>
                  <div class="control-field">
                    <span class="text-sm font-medium">{t("settingsCore.accessRoleLabel")}</span>
                    <ChoiceSelect
                      name="role"
                      aria-label={t("settingsCore.accessRoleLabel")}
                      value={inviteRole()}
                      disabled={busy()}
                      options={roleOptions()}
                      onChange={setInviteRole}
                    />
                  </div>
                </div>
                <Show when={error()}>
                  <p role="alert" class="m-0 text-sm text-danger">
                    {error()}
                  </p>
                </Show>
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <label class="control-check access-permission items-center whitespace-nowrap">
                    <Checkbox name="manageProject" disabled={busy()} />
                    {t("settingsCore.accessManageProject")}
                  </label>
                  <FormActions
                    busy={busy()}
                    submitLabel={t("settingsCore.accessAddMember")}
                    onCancel={() => setForm("idle")}
                  />
                </div>
              </form>
            </Show>
            <Show
              when={!query.loading() || members().length > 0}
              fallback={<SettingsCardSkeleton rows={3} label={t("common.loading")} />}
            >
              <ul class={LIST_CLASS}>
                <For each={members()} keyed={(member) => member.userId}>
                  {(member) => (
                    <li class={ROW_CLASS}>
                      <PersonSummary name={member().name} email={member().email} />
                      <Show
                        when={
                          ui().kind === "remove-member" &&
                          (ui() as { id: string }).id === member().userId
                        }
                        fallback={
                          <>
                            <ChoiceSelect
                              aria-label={t("settingsCore.accessRoleForAria", {
                                name: member().name,
                              })}
                              value={member().role}
                              disabled={busy()}
                              options={roleOptions()}
                              onChange={(v) =>
                                void act(() =>
                                  setMember(
                                    member().email,
                                    memberInput.shape.role.parse(v),
                                    member().manageProject,
                                  ),
                                )
                              }
                            />
                            <label class="control-check access-permission items-center whitespace-nowrap">
                              <Checkbox
                                aria-label={t("settingsCore.accessManageProjectForAria", {
                                  name: member().name,
                                })}
                                checked={member().manageProject}
                                disabled={busy()}
                                onCheckedChange={(next) =>
                                  void act(() =>
                                    setMember(member().email, member().role, next === true),
                                  )
                                }
                              />
                              {t("settingsCore.accessManageProject")}
                            </label>
                            <button
                              type="button"
                              class="quiet-button"
                              aria-label={t("settingsCore.accessRemoveMemberAria", {
                                name: member().name,
                              })}
                              disabled={busy()}
                              onClick={() => setUi({ kind: "remove-member", id: member().userId })}
                            >
                              {t("common.remove")}
                            </button>
                          </>
                        }
                      >
                        <SettingsConfirmInline
                          prompt={t("settingsCore.accessConfirmRemove")}
                          cancelLabel={t("common.keepAccess")}
                          confirmLabel={t("common.confirmRemoval")}
                          disabled={busy()}
                          onCancel={() => setUi({ kind: "idle" })}
                          onConfirm={() =>
                            void act(async () => {
                              const projectID = props.project?.id;
                              if (!projectID) return;
                              const current = member();
                              await removeProjectMember({
                                data: { projectId: projectID, id: current.userId },
                              });
                              await finishAction(
                                t("settingsCore.accessMemberRemoved", { name: current.name }),
                                true,
                              );
                            })
                          }
                        />
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={query.data() !== undefined && !busy() && members().length === 0}>
              <p class="model-settings-note">{t("settingsCore.accessNoMembers")}</p>
            </Show>
          </section>
        </Show>
        <Show when={settingsAction.notice()}>
          <p role="status" class="model-settings-note">
            {settingsAction.notice()}
          </p>
        </Show>
        <SettingsErrorBanner
          error={error() && !inAddForm() ? error() : ""}
          retryLabel={t("settingsCore.accessReloadButton")}
          disabled={busy()}
          onRetry={() => {
            settingsAction.clearError();
            void query.reload();
          }}
        />
      </div>
    </section>
  );
}
