import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import { plainErrorMessage } from "../../shared/command-error";
import {
  createAccount,
  endAccountSessions,
  getAccounts,
  getProjectMembers,
  getSecurityPolicy,
  removeProjectMember,
  saveProjectMember,
  setAccountAccess,
} from "../server-functions/access";
import { type ServerValue, serverCall } from "../server-functions/result";
import { memberInput } from "./commands";
import { FreshAuthentication } from "./fresh-authentication";

type Member = ServerValue<ReturnType<typeof getProjectMembers>>["members"][number];
type AccessScope = {
  readonly projectID: string | undefined;
  readonly systemManager: boolean;
};
type AccessData = {
  readonly members: Member[];
  readonly users: ServerValue<ReturnType<typeof getAccounts>>["users"];
  readonly companySignIn: boolean;
};

function AccountActions(props: {
  name: string;
  disabled: boolean;
  busy: boolean;
  protectedReason?: string | undefined;
  onSessions(): void;
  onDisable(): void;
  onEnable(): void;
}) {
  const reasonID = `account-actions-reason-${crypto.randomUUID()}`;
  return (
    <div class="access-account-actions relative ml-auto">
      <Menu>
        <MenuTrigger
          class="bare-icon size-8 p-1! pointer-coarse:size-11"
          aria-label={t("settingsCore.accessActionsFor", { name: props.name })}
        >
          <Icon name="more" />
        </MenuTrigger>
        <MenuContent
          class="access-account-menu w-[min(17rem,calc(100vw-var(--space-12)))] gap-1"
          align="end"
          aria-label={t("settingsCore.accessActionsFor", { name: props.name })}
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
              {props.disabled
                ? t("settingsCore.accessEnableAccount")
                : t("settingsCore.accessDisableAccount")}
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
  beforeCompanySignIn?: () => void;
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
      const [memberResult, userResult, policy] = await Promise.all([
        projectID
          ? serverCall(getProjectMembers({ data: [projectID], ...opts }))
          : Promise.resolve({ members: [] }),
        systemManager && !projectID
          ? serverCall(getAccounts({ data: [], ...opts }))
          : Promise.resolve({ users: [] }),
        serverCall(getSecurityPolicy({ data: [], ...opts })),
      ]);
      return {
        members: memberResult.members,
        users: userResult.users,
        companySignIn: policy.companySignIn,
      };
    },
    fallbackError: t("settingsCore.accessLoadFailed"),
    staleCacheKey: ({ projectID, systemManager }) =>
      projectID ? `access:project:${projectID}` : systemManager ? "access:system" : "access:viewer",
  });
  const members = () => query.data()?.members ?? [];
  const users = () => query.data()?.users ?? [];
  const companySignIn = () => query.data()?.companySignIn ?? false;
  const loaded = () => query.data() !== undefined;
  const [pendingManagement, setPendingManagement] = createSignal<Record<string, boolean>>({});
  const [mutating, setMutating] = createSignal(false);
  const [actionError, setActionError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [removing, setRemoving] = createSignal<string>();
  const [addAccountOpen, setAddAccountOpen] = createSignal(false);
  const [addMemberOpen, setAddMemberOpen] = createSignal(false);
  const [inviteRole, setInviteRole] = createSignal("developer");
  const [accountAction, setAccountAction] = createSignal<{
    id: string;
    kind: "disable" | "sessions";
  }>();
  const busy = () => mutating() || query.loading();
  const error = () => actionError() || query.error();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  async function act(operation: () => Promise<void>) {
    if (busy()) return;
    setMutating(true);
    setActionError("");
    setNotice("");
    try {
      await operation();
    } catch (cause) {
      if (!disposed)
        setActionError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.accessUpdateFailed"),
        );
    } finally {
      if (!disposed) setMutating(false);
    }
  }
  async function addAccount(form: HTMLFormElement) {
    const data = new FormData(form);
    await serverCall(
      createAccount({
        data: [
          {
            name: String(data.get("name") ?? ""),
            email: String(data.get("email") ?? ""),
            password: String(data.get("password") ?? ""),
          },
        ],
      }),
    );
    if (disposed) return;
    form.reset();
    setAddAccountOpen(false);
    await query.reload();
    if (!disposed && !query.error()) setNotice(t("settingsCore.accessAccountCreated"));
  }
  async function setMember(email: string, role: Member["role"], manageProject = false) {
    const projectID = props.project?.id;
    if (!projectID) return;
    await serverCall(saveProjectMember({ data: [projectID, { email, role, manageProject }] }));
    await query.reload();
    if (!disposed && !query.error()) setNotice(t("settingsCore.accessProjectSaved"));
  }
  async function removeMember(member: Member) {
    const projectID = props.project?.id;
    if (!projectID) return;
    await serverCall(removeProjectMember({ data: [projectID, member.userId] }));
    if (disposed) return;
    setRemoving(undefined);
    await query.reload();
    if (!disposed && !query.error())
      setNotice(t("settingsCore.accessMemberRemoved", { name: member.name }));
  }
  async function changeAccount(userID: string, kind: "access" | "sessions", disabled = true) {
    await serverCall(
      kind === "access"
        ? setAccountAccess({ data: [userID, disabled] })
        : endAccountSessions({ data: [userID] }),
    );
    if (disposed) return;
    setAccountAction(undefined);
    await query.reload();
    if (!disposed && !query.error()) {
      setNotice(
        kind === "sessions"
          ? t("settingsCore.accessSessionsEnded")
          : disabled
            ? t("settingsCore.accessAccountDisabled")
            : t("settingsCore.accessAccountEnabled"),
      );
    }
  }
  createChangeEffect(
    () => [props.project?.id, props.systemManager] as const,
    () => {
      setRemoving(undefined);
      setAccountAction(undefined);
      setAddAccountOpen(false);
      setAddMemberOpen(false);
      setNotice("");
      setActionError("");
    },
    { defer: true },
  );

  return (
    <section
      class="access-settings"
      aria-label={props.project ? t("settingsCore.navMembers") : t("settingsCore.navAccounts")}
    >
      <div
        class="model-settings-body access-settings-body grid gap-5"
        aria-busy={busy() ? "true" : "false"}
      >
        <FreshAuthentication beforeCompanySignIn={props.beforeCompanySignIn} />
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
                <Show when={!addAccountOpen()}>
                  <div class="settings-section-actions">
                    <button
                      type="button"
                      class="primary-button"
                      disabled={busy()}
                      onClick={() => {
                        setActionError("");
                        setAddAccountOpen(true);
                      }}
                    >
                      {t("settingsCore.accessAddAccount")}
                    </button>
                  </div>
                </Show>
              </Show>
            </div>
            <Show when={addAccountOpen() && !companySignIn()}>
              <form
                class="grid gap-3! rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 mb-3 min-w-0"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  void act(() => addAccount(form));
                }}
              >
                <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
                  <label class="control-field">
                    {t("settingsCore.accessNameLabel")}
                    <Input
                      name="name"
                      required
                      maxlength={200}
                      autocomplete="name"
                      disabled={busy()}
                    />
                  </label>
                  <label class="control-field">
                    {t("settingsCore.accessEmailLabel")}
                    <Input
                      name="email"
                      type="email"
                      required
                      maxlength={320}
                      autocomplete="email"
                      disabled={busy()}
                    />
                  </label>
                </div>
                <label class="control-field">
                  {t("settingsCore.accessInitialPasswordLabel")}
                  <Input
                    name="password"
                    type="password"
                    required
                    minlength={12}
                    maxlength={128}
                    autocomplete="new-password"
                    disabled={busy()}
                  />
                  <small class="text-ink-muted text-xs">
                    {t("settingsCore.accessInitialPasswordHint")}
                  </small>
                </label>
                <div class="control-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy()}
                    onClick={() => setAddAccountOpen(false)}
                  >
                    {t("common.cancel")}
                  </button>
                  <button type="submit" class="primary-button" disabled={busy()}>
                    {t("settingsCore.accessCreateAccount")}
                  </button>
                </div>
              </form>
            </Show>
            <ul class="access-list list-none p-0 m-0 border border-line-subtle rounded-md bg-card shadow-card [&>li+li]:border-t [&>li+li]:border-line-subtle">
              <For each={users()}>
                {(user) => (
                  <li class="flex items-center flex-wrap gap-y-2 gap-x-3 py-3 px-4">
                    <div class="access-person flex-1 min-w-0 max-[480px]:basis-full">
                      <strong class="block wrap-anywhere text-sm font-medium">{user.name}</strong>
                      <span class="block wrap-anywhere text-ink-muted text-xs">{user.email}</span>
                    </div>
                    <small class="text-ink-muted text-xs">
                      {user.directoryDisabled
                        ? t("settingsCore.accessStatusDirectoryDisabled")
                        : user.disabled
                          ? t("common.disabled")
                          : user.systemManager
                            ? t("settingsCore.accessStatusSystemManager")
                            : t("common.account")}
                    </small>
                    <Show
                      when={accountAction()?.id === user.id}
                      fallback={
                        <AccountActions
                          name={user.name}
                          disabled={user.disabled}
                          busy={busy()}
                          protectedReason={
                            user.id === props.userID
                              ? t("settingsCore.accessProtectedOwnAccount")
                              : user.emergency
                                ? t("settingsCore.accessProtectedEmergencyAdmin")
                                : undefined
                          }
                          onSessions={() => setAccountAction({ id: user.id, kind: "sessions" })}
                          onDisable={() => setAccountAction({ id: user.id, kind: "disable" })}
                          onEnable={() => void act(() => changeAccount(user.id, "access", false))}
                        />
                      }
                    >
                      <div class="access-confirm flex flex-wrap gap-2 items-center text-sm">
                        <span>
                          {accountAction()?.kind === "disable"
                            ? t("settingsCore.accessConfirmDisable")
                            : t("settingsCore.accessConfirmEndSessions")}
                        </span>
                        <button
                          type="button"
                          class="quiet-button"
                          disabled={busy()}
                          onClick={() => setAccountAction(undefined)}
                        >
                          {t("settingsCore.accessKeepAccess")}
                        </button>
                        <button
                          type="button"
                          class="danger-button"
                          disabled={busy()}
                          onClick={() =>
                            void act(() =>
                              changeAccount(
                                user.id,
                                accountAction()?.kind === "disable" ? "access" : "sessions",
                              ),
                            )
                          }
                        >
                          {t("common.confirm")}
                        </button>
                      </div>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
        <Show when={props.project}>
          {(_project) => (
            <section
              class="settings-section"
              aria-label={t("settingsCore.accessProjectMembershipAria")}
            >
              <div class="settings-section-header">
                <div>
                  <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
                    {t("settingsCore.accessProjectMembersTitle")}
                  </h3>
                  <p>{t("settingsCore.accessProjectMembersDescription")}</p>
                </div>
                <Show when={!addMemberOpen()}>
                  <div class="settings-section-actions">
                    <button
                      type="button"
                      class="primary-button"
                      disabled={busy()}
                      onClick={() => {
                        setActionError("");
                        setAddMemberOpen(true);
                      }}
                    >
                      {t("settingsCore.accessAddMember")}
                    </button>
                  </div>
                </Show>
              </div>
              <Show when={addMemberOpen()}>
                <form
                  class="access-add-member grid gap-3! rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-4 mb-3 min-w-0"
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
                      if (!disposed) {
                        form.reset();
                        setAddMemberOpen(false);
                      }
                    });
                  }}
                >
                  <div class="grid grid-cols-[minmax(0,1.2fr)_minmax(10rem,0.8fr)] gap-3 max-[640px]:grid-cols-1">
                    <label class="control-field">
                      {t("settingsCore.accessMemberEmailLabel")}
                      <Input
                        name="email"
                        type="email"
                        required
                        autocomplete="email"
                        placeholder={t("settingsCore.accessMemberEmailPlaceholder")}
                        disabled={busy()}
                      />
                    </label>
                    <div class="control-field">
                      <span class="text-sm font-medium">{t("settingsCore.accessRoleLabel")}</span>
                      <ChoiceSelect
                        name="role"
                        aria-label={t("settingsCore.accessRoleLabel")}
                        value={inviteRole()}
                        disabled={busy()}
                        options={[
                          { value: "developer", label: t("settingsCore.accessRoleDeveloper") },
                          {
                            value: "product-contributor",
                            label: t("settingsCore.accessRoleContributor"),
                          },
                        ]}
                        onChange={setInviteRole}
                      />
                    </div>
                  </div>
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
                        onClick={() => setAddMemberOpen(false)}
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
              <ul class="access-list list-none p-0 m-0 border border-line-subtle rounded-md bg-card shadow-card [&>li+li]:border-t [&>li+li]:border-line-subtle">
                <For each={members()}>
                  {(member) => (
                    <li class="flex items-center flex-wrap gap-y-2 gap-x-3 py-3 px-4">
                      <div class="access-person flex-1 min-w-0 max-[480px]:basis-full">
                        <strong class="block wrap-anywhere text-sm font-medium">
                          {member.name}
                        </strong>
                        <span class="block wrap-anywhere text-ink-muted text-xs">
                          {member.email}
                        </span>
                      </div>
                      <Show
                        when={removing() === member.userId}
                        fallback={
                          <>
                            <ChoiceSelect
                              aria-label={t("settingsCore.accessRoleForAria", {
                                name: member.name,
                              })}
                              value={member.role}
                              disabled={busy()}
                              options={[
                                {
                                  value: "developer",
                                  label: t("settingsCore.accessRoleDeveloper"),
                                },
                                {
                                  value: "product-contributor",
                                  label: t("settingsCore.accessRoleContributor"),
                                },
                              ]}
                              onChange={(value) => {
                                const role = memberInput.shape.role.parse(value);
                                void act(() => setMember(member.email, role, member.manageProject));
                              }}
                            />
                            <label class="control-check access-permission items-center whitespace-nowrap">
                              <Checkbox
                                aria-label={t("settingsCore.accessManageProjectForAria", {
                                  name: member.name,
                                })}
                                checked={pendingManagement()[member.userId] ?? member.manageProject}
                                disabled={busy()}
                                onCheckedChange={(next) => {
                                  const checked = next === true;
                                  setPendingManagement((current) => ({
                                    ...current,
                                    [member.userId]: checked,
                                  }));
                                  void act(() =>
                                    setMember(member.email, member.role, checked),
                                  ).finally(() => {
                                    setPendingManagement((current) => {
                                      const next = { ...current };
                                      delete next[member.userId];
                                      return next;
                                    });
                                  });
                                }}
                              />
                              {t("settingsCore.accessManageProject")}
                            </label>
                            <button
                              type="button"
                              class="quiet-button"
                              aria-label={t("settingsCore.accessRemoveMemberAria", {
                                name: member.name,
                              })}
                              disabled={busy()}
                              onClick={() => setRemoving(member.userId)}
                            >
                              {t("common.remove")}
                            </button>
                          </>
                        }
                      >
                        <div class="access-confirm flex flex-wrap gap-2 items-center text-sm">
                          <span>{t("settingsCore.accessConfirmRemove")}</span>
                          <button
                            type="button"
                            class="quiet-button"
                            disabled={busy()}
                            onClick={() => setRemoving(undefined)}
                          >
                            {t("settingsCore.accessKeepAccess")}
                          </button>
                          <button
                            type="button"
                            class="danger-button"
                            disabled={busy()}
                            onClick={() => void act(() => removeMember(member))}
                          >
                            {t("settingsCore.accessConfirmRemovalButton")}
                          </button>
                        </div>
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={loaded() && !busy() && members().length === 0}>
                <p class="model-settings-note">{t("settingsCore.accessNoMembers")}</p>
              </Show>
            </section>
          )}
        </Show>
        <Show when={notice()}>
          <p role="status" class="model-settings-note">
            {notice()}
          </p>
        </Show>
        <Show when={error() && !addAccountOpen() && !addMemberOpen()}>
          <div class="model-settings-error">
            <p role="alert">{error()}</p>
            <button
              type="button"
              class="quiet-button"
              disabled={busy()}
              onClick={() => {
                setActionError("");
                void query.reload();
              }}
            >
              {t("settingsCore.accessReloadButton")}
            </button>
          </div>
        </Show>
      </div>
    </section>
  );
}
