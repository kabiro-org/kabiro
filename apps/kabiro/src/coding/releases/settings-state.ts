import { createMemo, createSignal, untrack } from "solid-js";
import { type ReleaseSettingsView, releaseVersion } from "#domain/project";
import { formatDate, type TranslationKey, t } from "../../app/i18n/client";
import { createLiveQuery } from "../../app/realtime/reads";
import {
  createReleaseAccess,
  endProjectPublication,
  getProjectReleases,
  publishProjectRelease,
  reconcileProjectRelease,
  revokeReleaseAccess,
  rotateReleaseAccess,
} from "../../platform/server-functions/coding";
import { APIRequestError } from "../../shared/api-client";
import { createSettingsAction } from "../../shared/settings-action";

export type Release = ReleaseSettingsView["releases"][number];
export type ReleaseDialog =
  | { kind: "none" }
  | {
      kind: "confirm-publish";
      version: string;
      commitSHA: string;
      notes: string;
      commandID: string;
    }
  | { kind: "confirm-end"; releaseID: string }
  | { kind: "confirm-rotate"; grantID: string; commandID: string }
  | { kind: "confirm-revoke"; grantID: string }
  | { kind: "show-credential"; username: string; token: string | null; revealed: boolean };

const UNCONFIRMED = "Release command outcome is unconfirmed. Refresh before trying again.";
const REFRESH_ERR = "Could not refresh releases. Refresh to try again.";
const STATE_KEYS: Record<Release["state"], TranslationKey> = {
  pending: "settingsOps.releaseStatePending",
  dispatching: "settingsOps.releaseStateDispatching",
  running: "settingsOps.releaseStateRunning",
  checking: "settingsOps.releaseStateChecking",
  publishing: "common.publishing",
  published: "common.published",
  failed: "common.chatActivityFailed",
};

export const releaseStatus = (release: Release) => {
  const status = t(STATE_KEYS[release.state]);
  return release.endedAt ? t("settingsOps.releaseStatusEnded", { status }) : status;
};
export const releaseDateLabel = (value: string) =>
  formatDate(value, { day: "numeric", month: "short", year: "numeric" });

export function focusDecision(trigger: HTMLElement) {
  const entry = trigger.closest("li, dialog");
  queueMicrotask(() => {
    const el = entry?.querySelector<HTMLElement>(".release-confirmation");
    el?.querySelector<HTMLElement>("h4")?.focus();
    el?.scrollIntoView({ block: "nearest" });
  });
}

export function createReleaseSettingsState(props: { projectID: string; active: boolean }) {
  const [version, setVersion] = createSignal(() => {
    props.projectID;
    return "";
  });
  const [notes, setNotes] = createSignal(() => {
    props.projectID;
    return "";
  });
  const [name, setName] = createSignal(() => {
    props.projectID;
    return "";
  });
  const [scope, setScope] = createSignal<"git" | "packages">("git");
  const [dialog, setDialog] = createSignal<ReleaseDialog>((): ReleaseDialog => {
    props.projectID;
    props.active;
    return { kind: "none" };
  });
  const action = createSettingsAction({
    fallbackError: UNCONFIRMED,
    scope: () => props.projectID,
  });

  const runEpoch = createMemo(() => ({ projectID: props.projectID, active: props.active }));
  let accessCommand:
    | { epoch: object; commandID: string; name: string; scope: "git" | "packages" }
    | undefined;

  const releases = createLiveQuery<ReleaseSettingsView>({
    scope: () => (props.active && props.projectID ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "releases", resourceId: projectId }),
    staleCacheKey: (id) => `releases:project:${id}`,
    fetch: (projectID, signal) =>
      getProjectReleases({ data: projectID, ...(signal ? { signal } : {}) }),
    fallbackError: REFRESH_ERR,
    formatError: () => REFRESH_ERR,
  });

  const runAction = (execute: (current: () => boolean) => Promise<string | undefined>) => {
    const startEpoch = untrack(runEpoch);
    const isCurrent = () => !action.disposed() && untrack(runEpoch) === startEpoch;
    void action.run(
      async () => {
        try {
          const msg = await execute(isCurrent);
          if (isCurrent()) await releases.reload();
          return msg;
        } catch (cause) {
          throw cause instanceof APIRequestError ? cause : new Error(UNCONFIRMED);
        }
      },
      { isCurrent, notice: (msg) => msg },
    );
  };

  const view = releases.data;
  const activePublication = () =>
    Boolean(view()?.releases.some((r) => !r.endedAt && !["published", "failed"].includes(r.state)));
  const versionError = () =>
    version() && !releaseVersion.safeParse(version()).success
      ? "Use a stable version such as 1.4.0, without a v prefix."
      : view()?.releases.some((r) => r.version === version())
        ? "This version is already reserved. Choose a new version."
        : "";
  const publishReady = () => {
    const v = view();
    return Boolean(
      v?.canPublish &&
        v.candidateSHA &&
        !releases.error() &&
        !v.configurationError &&
        (!v.contract || v.configured) &&
        !activePublication(),
    );
  };
  const showCredential = (result: { username: string; token: string | null }) =>
    setDialog({ kind: "show-credential", ...result, revealed: false });

  return {
    view,
    version,
    setVersion,
    notes,
    setNotes,
    name,
    setName,
    scope,
    setScope,
    loadError: releases.error,
    dialog,
    setDialog,
    busy: action.busy,
    error: action.error,
    notice: action.notice,
    activePublication,
    versionError,
    versionHint: () => Boolean(!version() && publishReady()),
    canReview: () => Boolean(publishReady() && version() && !versionError()),
    reload: () => releases.reload(),
    reviewPublication: (commitSHA: string) => {
      if (!untrack(() => Boolean(publishReady() && version() && !versionError()))) return;
      setDialog({
        kind: "confirm-publish",
        version: version(),
        commitSHA,
        notes: notes(),
        commandID: crypto.randomUUID(),
      });
    },
    confirmPublish: (
      p: Extract<ReleaseDialog, { kind: "confirm-publish" }>,
      onPublished?: () => void,
    ) =>
      runAction(async (cur) => {
        await publishProjectRelease({
          data: {
            id: props.projectID,
            input: {
              version: p.version,
              commitSHA: p.commitSHA,
              notes: p.notes,
              commandID: p.commandID,
            },
          },
        });
        if (!cur()) return undefined;
        setDialog({ kind: "none" });
        setVersion("");
        setNotes("");
        onPublished?.();
        return "Publication requested. Check Release history for its outcome.";
      }),
    reconcileRelease: (releaseID: string) =>
      runAction(async (cur) => {
        await reconcileProjectRelease({ data: { projectId: props.projectID, id: releaseID } });
        return cur() ? "Outcome checked. No new run was started." : undefined;
      }),
    confirmEndAttempt: (releaseID: string) =>
      runAction(async (cur) => {
        await endProjectPublication({ data: { projectId: props.projectID, id: releaseID } });
        if (cur()) setDialog({ kind: "none" });
        return undefined;
      }),
    submitAccess: (onCreated?: () => void) =>
      runAction(async (cur) => {
        setDialog({ kind: "none" });
        const epoch = untrack(runEpoch);
        if (
          accessCommand?.epoch !== epoch ||
          accessCommand.name !== name() ||
          accessCommand.scope !== scope()
        )
          accessCommand = {
            epoch,
            commandID: crypto.randomUUID(),
            name: name(),
            scope: scope(),
          };
        const { commandID, name: grantName, scope: grantScope } = accessCommand;
        const result = await createReleaseAccess({
          data: { id: props.projectID, input: { commandID, name: grantName, scope: grantScope } },
        });
        if (!cur()) return undefined;
        accessCommand = undefined;
        showCredential(result);
        setName("");
        onCreated?.();
        return undefined;
      }),
    confirmRotation: (grantID: string, commandID: string) =>
      runAction(async (cur) => {
        const result = await rotateReleaseAccess({
          data: { projectId: props.projectID, id: grantID, input: commandID },
        });
        if (!cur()) return undefined;
        showCredential(result);
        return "Old access revoked. Install the replacement credential in the consumer.";
      }),
    confirmRevocation: (grantID: string) =>
      runAction(async (cur) => {
        await revokeReleaseAccess({ data: { projectId: props.projectID, id: grantID } });
        if (!cur()) return undefined;
        setDialog({ kind: "none" });
        return "Read access revoked. Already downloaded content cannot be recalled.";
      }),
    toggleCredentialReveal: () =>
      setDialog((c) => (c.kind === "show-credential" ? { ...c, revealed: !c.revealed } : c)),
  };
}

export type ReleaseSettingsState = ReturnType<typeof createReleaseSettingsState>;
