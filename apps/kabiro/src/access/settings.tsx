import { createEffect, createSignal, For, Show } from "solid-js";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Checkbox } from "../ui/checkbox";
import { ChoiceSelect } from "../ui/select";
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
import { SettingsDialog } from "../ui/settings-dialog";
import { AccountActions } from "./account-actions";
import { memberInput } from "./commands";
import { FreshAuthentication } from "./fresh-authentication";

type Member = ServerValue<ReturnType<typeof getProjectMembers>>["members"][number];

export function AccessSettings(props: {
  userID?: string | undefined;
  systemManager: boolean;
  project?: { id: string; name: string } | undefined;
  beforeCompanySignIn?: () => void;
}) {
  const [members, setMembers] = createSignal<Member[]>([]);
  const [pendingManagement, setPendingManagement] = createSignal<Record<string, boolean>>({});
  const [users, setUsers] = createSignal<ServerValue<ReturnType<typeof getAccounts>>["users"]>([]);
  const [companySignIn, setCompanySignIn] = createSignal(false);
  const [loaded, setLoaded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [removing, setRemoving] = createSignal<string>();
  const [addAccountOpen, setAddAccountOpen] = createSignal(false);
  const [addMemberOpen, setAddMemberOpen] = createSignal(false);
  const [inviteRole, setInviteRole] = createSignal("developer");
  const [accountAction, setAccountAction] = createSignal<{
    id: string;
    kind: "disable" | "sessions";
  }>();
  let disposed = false;
  let loadVersion = 0;
  const currentScope = () => ({
    projectID: props.project?.id,
    systemManager: props.systemManager,
  });
  async function load({ projectID, systemManager } = currentScope()) {
    const version = ++loadVersion;
    const [memberResult, userResult, policy] = await Promise.all([
      projectID
        ? serverCall(getProjectMembers({ data: [projectID] }))
        : Promise.resolve({ members: [] }),
      systemManager && !projectID
        ? serverCall(getAccounts({ data: [] }))
        : Promise.resolve({ users: [] }),
      serverCall(getSecurityPolicy({ data: [] })),
    ]);
    if (!disposed && version === loadVersion) {
      setMembers(memberResult.members);
      setUsers(userResult.users);
      setCompanySignIn(policy.companySignIn);
      setLoaded(true);
    }
  }
  async function act(operation: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (cause) {
      if (!disposed)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.accessUpdateFailed"),
        );
    } finally {
      if (!disposed) setBusy(false);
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
    await load();
    if (!disposed) setNotice(t("settingsCore.accessAccountCreated"));
  }
  async function setMember(email: string, role: Member["role"], manageProject = false) {
    const projectID = props.project?.id;
    if (!projectID) return;
    await serverCall(saveProjectMember({ data: [projectID, { email, role, manageProject }] }));
    await load();
    if (!disposed) setNotice(t("settingsCore.accessProjectSaved"));
  }
  async function removeMember(member: Member) {
    const projectID = props.project?.id;
    if (!projectID) return;
    await serverCall(removeProjectMember({ data: [projectID, member.userId] }));
    if (disposed) return;
    setRemoving(undefined);
    await load();
    if (!disposed) setNotice(t("settingsCore.accessMemberRemoved", { name: member.name }));
  }
  async function changeAccount(userID: string, kind: "access" | "sessions", disabled = true) {
    await serverCall(
      kind === "access"
        ? setAccountAccess({ data: [userID, disabled] })
        : endAccountSessions({ data: [userID] }),
    );
    setAccountAction(undefined);
    await load();
    setNotice(
      kind === "sessions"
        ? t("settingsCore.accessSessionsEnded")
        : disabled
          ? t("settingsCore.accessAccountDisabled")
          : t("settingsCore.accessAccountEnabled"),
    );
  }
  createEffect(
    () => [props.project?.id, props.systemManager] as const,
    ([projectID, systemManager]) => {
      disposed = false;
      setMembers([]);
      setUsers([]);
      setLoaded(false);
      setRemoving(undefined);
      setAccountAction(undefined);
      setAddAccountOpen(false);
      setAddMemberOpen(false);
      setNotice("");
      setError("");
      setBusy(true);
      const loading = load({ projectID, systemManager });
      const version = loadVersion;
      void loading
        .catch((cause) => {
          if (!disposed && version === loadVersion)
            setError(
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("settingsCore.accessLoadFailed"),
            );
        })
        .finally(() => {
          if (!disposed && version === loadVersion) setBusy(false);
        });
      return () => {
        disposed = true;
        loadVersion++;
      };
    },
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
                <div class="settings-section-actions">
                  <button
                    type="button"
                    class="primary-button"
                    disabled={busy()}
                    onClick={() => {
                      setError("");
                      setAddAccountOpen(true);
                    }}
                  >
                    {t("settingsCore.accessAddAccount")}
                  </button>
                </div>
              </Show>
            </div>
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
            <SettingsDialog
              open={addAccountOpen() && !companySignIn()}
              title={t("settingsCore.accessAddAccount")}
              subtitle={t("settingsCore.accessAddAccountSubtitle")}
              closeDisabled={busy()}
              onClose={() => setAddAccountOpen(false)}
            >
              <form
                class="grid gap-3! min-w-0"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  void act(() => addAccount(form));
                }}
              >
                <label class="control-field">
                  {t("settingsCore.accessNameLabel")}
                  <input
                    name="name"
                    required
                    maxlength={200}
                    autocomplete="name"
                    disabled={busy()}
                  />
                </label>
                <label class="control-field">
                  {t("settingsCore.accessEmailLabel")}
                  <input
                    name="email"
                    type="email"
                    required
                    maxlength={320}
                    autocomplete="email"
                    disabled={busy()}
                  />
                </label>
                <label class="control-field">
                  {t("settingsCore.accessInitialPasswordLabel")}
                  <input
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
                <Show when={error()}>
                  <p role="alert" class="access-error mt-3 mb-0 mx-0 text-danger text-sm">
                    {error()}
                  </p>
                </Show>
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
            </SettingsDialog>
          </section>
        </Show>
        <Show when={props.project}>
          {(project) => (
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
                <div class="settings-section-actions">
                  <button
                    type="button"
                    class="primary-button"
                    disabled={busy()}
                    onClick={() => {
                      setError("");
                      setAddMemberOpen(true);
                    }}
                  >
                    {t("settingsCore.accessAddMember")}
                  </button>
                </div>
              </div>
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
              <SettingsDialog
                open={addMemberOpen()}
                title={t("settingsCore.accessAddMember")}
                subtitle={t("settingsCore.accessAddMemberSubtitle", { project: project().name })}
                closeDisabled={busy()}
                onClose={() => setAddMemberOpen(false)}
              >
                <form
                  class="access-add-member mt-3 grid gap-3! min-w-0"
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
                  <label class="control-field">
                    {t("settingsCore.accessMemberEmailLabel")}
                    <input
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
                  <label class="control-check access-permission items-center whitespace-nowrap">
                    <Checkbox name="manageProject" disabled={busy()} />
                    {t("settingsCore.accessManageProject")}
                  </label>
                  <Show when={error()}>
                    <p role="alert" class="access-error mt-3 mb-0 mx-0 text-danger text-sm">
                      {error()}
                    </p>
                  </Show>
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
                </form>
              </SettingsDialog>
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
              onClick={() => void act(load)}
            >
              {t("settingsCore.accessReloadButton")}
            </button>
          </div>
        </Show>
      </div>
    </section>
  );
}
