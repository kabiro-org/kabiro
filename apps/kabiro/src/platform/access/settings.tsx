import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  createUniqueId,
  For,
  Show,
} from "solid-js";
import { t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import {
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
type AccessData = {
  readonly members: Member[];
  readonly users: Awaited<ReturnType<typeof getAccounts>>["users"];
  readonly companySignIn: boolean;
};
type AccessUiState =
  | { kind: "idle" | "add-account" | "add-member" }
  | { kind: "remove-member"; id: string }
  | { kind: "account-action"; id: string; action: "disable" | "sessions" };

const roleOptions = () => [
  { value: "developer", label: t("common.roleDeveloper") },
  { value: "product-contributor", label: t("settingsCore.accessRoleContributor") },
];

const LIST_CLASS =
  "access-list list-none p-0 m-0 border border-line-subtle rounded-md bg-card shadow-card [&>li+li]:border-t [&>li+li]:border-line-subtle";
const FORM_PANEL_CLASS =
  "grid gap-3! rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 mb-3 min-w-0";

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
            disabled={props.busy || (!props.disabled && Boolean(props.protectedReason))}
            aria-describedby={!props.disabled && props.protectedReason ? reasonID : undefined}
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
          <Show when={!props.disabled && props.protectedReason}>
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
  const query = createLiveQuery<AccessData, AccessScope>({
    scope,
    readSource: () => null,
    fetch: async ({ projectID, systemManager }, signal) => {
      const opts = signal ? { signal } : {};
      const [m, u, p] = await Promise.all([
        projectID
          ? getProjectMembers({ data: [projectID], ...opts })
          : Promise.resolve({ members: [] }),
        systemManager && !projectID
          ? getAccounts({ data: [], ...opts })
          : Promise.resolve({ users: [] }),
        getSecurityPolicy({ data: [], ...opts }),
      ]);
      return { members: m.members, users: u.users, companySignIn: p.companySignIn };
    },
    fallbackError: t("settingsCore.accessLoadFailed"),
    staleCacheKey: ({ projectID, systemManager }) =>
      projectID ? `access:project:${projectID}` : systemManager ? "access:system" : "access:viewer",
  });
  const [pendingManagement, setPendingManagement] = createOptimistic<Record<string, boolean>>({});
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
  const act = (operation: () => Promise<void>) =>
    busy() ? Promise.resolve() : settingsAction.run(operation);

  async function finishAction(message: string, closeUi = false) {
    if (closeUi && !settingsAction.disposed()) setUi({ kind: "idle" });
    await query.reload();
    if (!settingsAction.disposed() && !query.error()) settingsAction.setNotice(message);
  }

  async function setMember(email: string, role: Member["role"], manageProject = false) {
    const projectID = props.project?.id;
    if (!projectID) return;
    await saveProjectMember({ data: [projectID, { email, role, manageProject }] });
    await finishAction(t("settingsCore.accessProjectSaved"));
  }

  const toggleManageProject = action(async function* (member: Member, checked: boolean) {
    if (busy()) return;
    setPendingManagement((cur) => ({ ...cur, [member.userId]: checked }));
    yield act(() => setMember(member.email, member.role, checked));
  });

  const members = () => query.data()?.members ?? [];
  const users = () => query.data()?.users ?? [];
  const companySignIn = () => query.data()?.companySignIn ?? false;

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
            <div class="settings-section-header">
              <div>
                <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
                  {t("settingsCore.accessManagedAccountsTitle")}
                </h3>
                <p>{t("settingsCore.accessManagedAccountsDescription")}</p>
              </div>
              <Show
                when={!companySignIn()}
                fallback={
                  <p class="model-settings-note">{t("settingsCore.accessDirectoryManagedNote")}</p>
                }
              >
                <Show when={ui().kind !== "add-account"}>
                  <div class="settings-section-actions">
                    <button
                      type="button"
                      class="primary-button"
                      disabled={busy()}
                      onClick={() => {
                        settingsAction.clearError();
                        setUi({ kind: "add-account" });
                      }}
                    >
                      {t("settingsCore.accessAddAccount")}
                    </button>
                  </div>
                </Show>
              </Show>
            </div>
            <Show when={ui().kind === "add-account" && !companySignIn()}>
              <form
                class={FORM_PANEL_CLASS}
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const data = new FormData(form);
                  void act(async () => {
                    await createAccount({
                      data: [
                        {
                          name: String(data.get("name") ?? ""),
                          email: String(data.get("email") ?? ""),
                          password: String(data.get("password") ?? ""),
                        },
                      ],
                    });
                    if (settingsAction.disposed()) return;
                    form.reset();
                    await finishAction(t("settingsCore.accessAccountCreated"), true);
                  });
                }}
              >
                <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
                  <SettingsField for="account-name" label={t("common.name")}>
                    <Input
                      id="account-name"
                      name="name"
                      required
                      maxlength={200}
                      autocomplete="name"
                      disabled={busy()}
                    />
                  </SettingsField>
                  <SettingsField for="account-email" label={t("common.email")}>
                    <Input
                      id="account-email"
                      name="email"
                      type="email"
                      required
                      maxlength={320}
                      autocomplete="email"
                      disabled={busy()}
                    />
                  </SettingsField>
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
                <div class="control-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() => {
                      settingsAction.clearError();
                      setUi({ kind: "idle" });
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                  <button type="submit" class="primary-button" disabled={busy()}>
                    {t("settingsCore.accessCreateAccount")}
                  </button>
                </div>
              </form>
            </Show>
            <ul class={LIST_CLASS}>
              <For each={users()} keyed={(user) => user.id}>
                {(user) => {
                  const pendingAction = () => {
                    const cur = ui();
                    return cur.kind === "account-action" && cur.id === user().id
                      ? cur.action
                      : undefined;
                  };
                  const runAccountChange = (kind: "access" | "sessions", disabled = true) =>
                    act(async () => {
                      const uid = user().id;
                      await (kind === "access"
                        ? setAccountAccess({ data: [uid, disabled] })
                        : endAccountSessions({ data: [uid] }));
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
                  return (
                    <li class="flex items-center flex-wrap gap-y-2 gap-x-3 py-3 px-4">
                      <div class="access-person flex-1 min-w-0 max-[480px]:basis-full">
                        <strong class="block wrap-anywhere text-sm font-medium">
                          {user().name}
                        </strong>
                        <span class="block wrap-anywhere text-ink-muted text-xs">
                          {user().email}
                        </span>
                      </div>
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
                              setUi({ kind: "account-action", id: user().id, action: "sessions" })
                            }
                            onDisable={() =>
                              setUi({ kind: "account-action", id: user().id, action: "disable" })
                            }
                            onEnable={() => void runAccountChange("access", false)}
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
                              void runAccountChange(kind() === "disable" ? "access" : "sessions")
                            }
                          />
                        )}
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </section>
        </Show>
        <Show when={props.project}>
          <section
            class="settings-section"
            aria-label={t("settingsCore.accessProjectMembershipAria")}
          >
            <div class="settings-section-header">
              <div>
                <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
                  {t("common.projectMembers")}
                </h3>
                <p>{t("settingsCore.accessProjectMembersDescription")}</p>
              </div>
              <Show when={ui().kind !== "add-member"}>
                <div class="settings-section-actions">
                  <button
                    type="button"
                    class="primary-button"
                    disabled={busy()}
                    onClick={() => {
                      settingsAction.clearError();
                      setUi({ kind: "add-member" });
                    }}
                  >
                    {t("settingsCore.accessAddMember")}
                  </button>
                </div>
              </Show>
            </div>
            <Show when={ui().kind === "add-member"}>
              <form
                class={["access-add-member", FORM_PANEL_CLASS]}
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const data = new FormData(form);
                  void act(async () => {
                    await setMember(
                      memberInput.shape.email.parse(data.get("email")),
                      memberInput.shape.role.parse(data.get("role")),
                      data.get("manageProject") === "on",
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
                  <div class="control-actions">
                    <button
                      type="button"
                      class="quiet-button"
                      disabled={busy()}
                      onClick={() => {
                        settingsAction.clearError();
                        setUi({ kind: "idle" });
                      }}
                    >
                      {t("common.cancel")}
                    </button>
                    <button type="submit" class="primary-button" disabled={busy()}>
                      {t("settingsCore.accessAddMember")}
                    </button>
                  </div>
                </div>
              </form>
            </Show>
            <ul class={LIST_CLASS}>
              <For each={members()} keyed={(member) => member.userId}>
                {(member) => (
                  <li class="flex items-center flex-wrap gap-y-2 gap-x-3 py-3 px-4">
                    <div class="access-person flex-1 min-w-0 max-[480px]:basis-full">
                      <strong class="block wrap-anywhere text-sm font-medium">
                        {member().name}
                      </strong>
                      <span class="block wrap-anywhere text-ink-muted text-xs">
                        {member().email}
                      </span>
                    </div>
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
                            onChange={(value) =>
                              void act(() =>
                                setMember(
                                  member().email,
                                  memberInput.shape.role.parse(value),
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
                              checked={
                                pendingManagement()[member().userId] ?? member().manageProject
                              }
                              disabled={busy()}
                              onCheckedChange={(next) =>
                                void act(() => toggleManageProject(member(), next === true))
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
                            await removeProjectMember({ data: [projectID, current.userId] });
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
          error={
            error() && ui().kind !== "add-account" && ui().kind !== "add-member" ? error() : ""
          }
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
