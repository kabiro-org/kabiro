import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsCard,
  SettingsConfirmInline,
  SettingsErrorBanner,
  SettingsField,
} from "../../app/ui/settings-controls";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";
import { memberInput } from "./contracts";
import { FormBar, ListBody } from "./profile-settings";

type Account = Awaited<ReturnType<typeof rpc.getAccounts>>["users"][number];
type Member = Awaited<ReturnType<typeof rpc.getProjectMembers>>["members"][number];
type UiState =
  | { kind: "idle" | "add-account" | "add-member" }
  | { kind: "remove-member"; id: string }
  | { kind: "account-action"; id: string; action: "disable" | "sessions" };

const roleOptions = () => [
  { value: "developer", label: t("common.roleDeveloper") },
  { value: "product-contributor", label: t("settingsCore.accessRoleContributor") },
];
const FORM_CLS = "grid gap-3! rounded-sm border border-line-subtle bg-subpane p-4 min-w-0";
const ROW_CLS =
  "flex items-center flex-wrap gap-y-2 gap-x-3 py-3 px-2 transition-colors duration-[var(--duration-fast)] ease-standard hover:bg-row-hover";

const Person = (p: { name: string; email: string }) => (
  <div class="flex-1 min-w-0 max-[480px]:basis-full">
    <strong class="block wrap-anywhere text-sm font-medium">{p.name}</strong>
    <span class="block wrap-anywhere text-ink-muted text-xs">{p.email}</span>
  </div>
);

function AccountRow(p: {
  user: Account;
  selfID?: string | undefined;
  pending?: "disable" | "sessions" | undefined;
  busy: boolean;
  onStart: (action: "disable" | "sessions") => void;
  onCancel: () => void;
  onRun: (kind: "access" | "sessions", disabled?: boolean) => void;
}) {
  const reason = () =>
    p.user.id === p.selfID
      ? t("settingsCore.accessProtectedOwnAccount")
      : p.user.emergency
        ? t("settingsCore.accessProtectedEmergencyAdmin")
        : undefined;
  const locked = () => !p.user.disabled && Boolean(reason());

  return (
    <li class={ROW_CLS}>
      <Person name={p.user.name} email={p.user.email} />
      <small class="text-ink-muted text-xs">
        {t(
          p.user.disabled
            ? "common.disabled"
            : p.user.systemManager
              ? "settingsCore.accessStatusSystemManager"
              : "common.account",
        )}
      </small>
      <Show
        when={p.pending}
        fallback={
          <div class="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              variant="quiet"
              size="md"
              disabled={p.busy}
              onClick={() => p.onStart("sessions")}
            >
              {t("settingsCore.accessEndBrowserSessions")}
            </Button>
            <Button
              variant="quiet"
              size="md"
              disabled={p.busy || locked()}
              title={locked() ? reason() : undefined}
              onClick={() => (p.user.disabled ? p.onRun("access", false) : p.onStart("disable"))}
            >
              {t(
                p.user.disabled
                  ? "settingsCore.accessEnableAccount"
                  : "settingsCore.accessDisableAccount",
              )}
            </Button>
          </div>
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
            disabled={p.busy}
            onCancel={() => p.onCancel()}
            onConfirm={() => p.onRun(kind() === "disable" ? "access" : "sessions")}
          />
        )}
      </Show>
    </li>
  );
}

export function AccessSettings(props: {
  userID?: string | undefined;
  companySignIn: boolean;
  systemManager: boolean;
  project?: { id: string; name: string } | undefined;
  onProjectDeleted?: (() => void) | undefined;
}) {
  const [deleteConfirm, setDeleteConfirm] = createSignal<{ projectId: string; text: string }>({
    projectId: "",
    text: "",
  });
  const deleteConfirmFor = (projectId: string) =>
    deleteConfirm().projectId === projectId ? deleteConfirm().text : "";
  const scope = createMemo(() => ({
    projectID: props.project?.id,
    systemManager: props.systemManager,
  }));
  const query = createAsyncRead({
    scope,
    fetch: async ({ projectID, systemManager }, signal) => {
      const [m, u] = await Promise.all([
        projectID ? rpc.getProjectMembers(projectID, signal) : Promise.resolve({ members: [] }),
        systemManager && !projectID
          ? rpc.getAccounts(undefined, signal)
          : Promise.resolve({ users: [] }),
      ]);
      return { members: m.members, users: u.users, companySignIn: props.companySignIn };
    },
    fallbackError: t("settingsCore.accessLoadFailed"),
  });
  const settingsAction = createSettingsAction({
    fallbackError: t("settingsCore.accessUpdateFailed"),
    scope,
  });
  const [ui, setUi] = createSignal<UiState>((): UiState => {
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
    if (!props.project?.id) return;
    await rpc.saveProjectMember({ id: props.project.id, input: { email, role, manageProject } });
    await finishAction(t("settingsCore.accessProjectSaved"));
  }

  const submitForm = (e: SubmitEvent, op: (fd: FormData) => Promise<void>) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const fd = new FormData(form);
    void act(async () => {
      await op(fd);
      if (!settingsAction.disposed()) form.reset();
    });
  };

  const runAccountChange = (uid: string, kind: "access" | "sessions", disabled = true) =>
    void act(async () => {
      await (kind === "access"
        ? rpc.setAccountAccess({ id: uid, input: disabled })
        : rpc.endAccountSessions(uid));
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
      class="model-settings-body grid gap-0"
      aria-label={t(props.project ? "settingsCore.navMembers" : "settingsCore.navAccounts")}
      aria-busy={busy() ? "true" : "false"}
    >
      <Show when={props.systemManager && !props.project}>
        <SettingsCard
          ariaLabel={t("settingsCore.accessManagedAccountsTitle")}
          title={t("settingsCore.accessManagedAccountsTitle")}
          description={t("settingsCore.accessManagedAccountsDescription")}
          actions={
            <Show
              when={!companySignIn() && ui().kind !== "add-account"}
              fallback={
                <Show when={companySignIn()}>
                  <p class="model-settings-note">{t("settingsCore.accessDirectoryManagedNote")}</p>
                </Show>
              }
            >
              <Button
                variant="primary"
                size="md"
                disabled={busy()}
                onClick={() => setForm("add-account")}
              >
                {t("settingsCore.accessAddAccount")}
              </Button>
            </Show>
          }
        >
          <Show when={ui().kind === "add-account" && !companySignIn()}>
            <form
              class={FORM_CLS}
              onSubmit={(e) =>
                submitForm(e, async (fd) => {
                  await rpc.createAccount({
                    name: String(fd.get("name") ?? ""),
                    email: String(fd.get("email") ?? ""),
                    password: String(fd.get("password") ?? ""),
                  });
                  if (!settingsAction.disposed())
                    await finishAction(t("settingsCore.accessAccountCreated"), true);
                })
              }
            >
              <div class="grid grid-cols-2 gap-3 max-[640px]:grid-cols-1">
                <SettingsField for="account-name" label={t("common.name")}>
                  <Input
                    id="account-name"
                    name="name"
                    type="text"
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
              <FormBar
                busy={busy()}
                label={t("settingsCore.accessCreateAccount")}
                onCancel={() => setForm("idle")}
              />
            </form>
          </Show>
          <ListBody
            loading={query.loading()}
            count={users().length}
            showEmpty
            emptyText={t("settingsCore.accessNoAccounts")}
          >
            <For each={users()} keyed={(user) => user.id}>
              {(user) => {
                const pending = () => {
                  const s = ui();
                  return s.kind === "account-action" && s.id === user().id ? s.action : undefined;
                };
                return (
                  <AccountRow
                    user={user()}
                    selfID={props.userID}
                    pending={pending()}
                    busy={busy()}
                    onStart={(action) => setUi({ kind: "account-action", id: user().id, action })}
                    onCancel={() => setUi({ kind: "idle" })}
                    onRun={(kind, disabled) => runAccountChange(user().id, kind, disabled)}
                  />
                );
              }}
            </For>
          </ListBody>
        </SettingsCard>
      </Show>

      <Show when={props.project}>
        <SettingsCard
          ariaLabel={t("settingsCore.accessProjectMembershipAria")}
          title={t("common.projectMembers")}
          description={t("settingsCore.accessProjectMembersDescription")}
          actions={
            <Show when={ui().kind !== "add-member"}>
              <Button
                variant="primary"
                size="md"
                disabled={busy()}
                onClick={() => setForm("add-member")}
              >
                {t("settingsCore.accessAddMember")}
              </Button>
            </Show>
          }
        >
          <Show when={ui().kind === "add-member"}>
            <form
              class={FORM_CLS}
              onSubmit={(e) =>
                submitForm(e, async (fd) => {
                  await setMember(
                    memberInput.shape.email.parse(fd.get("email")),
                    memberInput.shape.role.parse(fd.get("role")),
                    fd.get("manageProject") === "on",
                  );
                  if (!settingsAction.disposed()) setUi({ kind: "idle" });
                })
              }
            >
              <div class="grid grid-cols-[minmax(0,1.2fr)_minmax(10rem,0.8fr)] gap-3 max-[640px]:grid-cols-1">
                <SettingsField for="member-email" label={t("settingsCore.accessMemberEmailLabel")}>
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
                <label class="control-check items-center whitespace-nowrap">
                  <Checkbox name="manageProject" disabled={busy()} />
                  {t("settingsCore.accessManageProject")}
                </label>
                <FormBar
                  busy={busy()}
                  label={t("settingsCore.accessAddMember")}
                  onCancel={() => setForm("idle")}
                />
              </div>
            </form>
          </Show>
          <ListBody
            loading={query.loading()}
            count={members().length}
            showEmpty={query.data() !== undefined && !busy()}
            emptyText={t("settingsCore.accessNoMembers")}
          >
            <For each={members()} keyed={(member) => member.userId}>
              {(member) => (
                <li class={ROW_CLS}>
                  <Person name={member().name} email={member().email} />
                  <Show
                    when={(() => {
                      const s = ui();
                      return s.kind === "remove-member" && s.id === member().userId;
                    })()}
                    fallback={
                      <>
                        <ChoiceSelect
                          aria-label={t("settingsCore.accessRoleForAria", { name: member().name })}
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
                        <label class="control-check items-center whitespace-nowrap">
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
                        <Button
                          variant="quiet"
                          size="md"
                          aria-label={t("settingsCore.accessRemoveMemberAria", {
                            name: member().name,
                          })}
                          disabled={busy()}
                          onClick={() => setUi({ kind: "remove-member", id: member().userId })}
                        >
                          {t("common.remove")}
                        </Button>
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
                          if (!props.project?.id) return;
                          const cur = member();
                          await rpc.removeProjectMember({
                            projectId: props.project.id,
                            id: cur.userId,
                          });
                          await finishAction(
                            t("settingsCore.accessMemberRemoved", { name: cur.name }),
                            true,
                          );
                        })
                      }
                    />
                  </Show>
                </li>
              )}
            </For>
          </ListBody>
        </SettingsCard>
      </Show>

      <Show when={props.project}>
        {(proj) => (
          <SettingsCard
            title={t("settingsCore.deleteProjectTitle")}
            description={t("settingsCore.deleteProjectDesc")}
          >
            <div class="grid max-w-md gap-2">
              <label class="grid gap-1 text-xs text-ink-muted">
                <span>{t("settingsCore.deleteProjectConfirmLabel", { name: proj().name })}</span>
                <Input
                  type="text"
                  value={deleteConfirmFor(proj().id)}
                  disabled={busy()}
                  placeholder={proj().name}
                  onValueChange={(text) => setDeleteConfirm({ projectId: proj().id, text })}
                />
              </label>
              <div>
                <Button
                  variant="quiet"
                  size="sm"
                  class="text-danger"
                  disabled={busy() || deleteConfirmFor(proj().id).trim() !== proj().name}
                  onClick={() => {
                    const target = proj();
                    if (deleteConfirmFor(target.id).trim() !== target.name) return;
                    void act(async () => {
                      await rpc.deleteProject(target.id);
                      setDeleteConfirm({ projectId: "", text: "" });
                      props.onProjectDeleted?.();
                    });
                  }}
                >
                  {t("settingsCore.deleteProjectButton")}
                </Button>
              </div>
            </div>
          </SettingsCard>
        )}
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
    </section>
  );
}
