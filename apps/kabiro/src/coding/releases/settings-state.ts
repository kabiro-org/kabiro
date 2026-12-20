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
export type ConfirmSpec = {
  title: string;
  body: string;
  cancel: string;
  confirm: string;
  onConfirm: () => void;
};
export type CredentialModal = { username: string; token: string | null; revealed: boolean };
type ReleaseScope = { readonly projectID: string; readonly refreshTick: number };

const STATE_KEYS: Record<Release["state"], TranslationKey> = {
  pending: "settingsOps.releaseStatePending",
  dispatching: "settingsOps.releaseStateDispatching",
  running: "settingsOps.releaseStateRunning",
  checking: "settingsOps.releaseStateChecking",
  publishing: "common.publishing",
  published: "common.published",
  failed: "common.chatActivityFailed",
};

export const releaseStatus = (r: Release) => {
  const status = t(STATE_KEYS[r.state]);
  return r.endedAt ? t("settingsOps.releaseStatusEnded", { status }) : status;
};

export const releaseDateLabel = (value: string) =>
  formatDate(value, { day: "numeric", month: "short", year: "numeric" });

export function createReleaseSettingsState(props: {
  projectID: string;
  active: boolean;
  refreshTick?: number | undefined;
}) {
  const resetText = () => {
    props.projectID;
    return "";
  };
  const resetModal = () => {
    props.projectID;
    props.active;
    return undefined;
  };
  const [version, setVersion] = createSignal(resetText);
  const [notes, setNotes] = createSignal(resetText);
  const [name, setName] = createSignal(resetText);
  const [scope, setScope] = createSignal<"git" | "packages">("git");
  const [confirm, setConfirm] = createSignal<ConfirmSpec | undefined>(resetModal);
  const [credential, setCredential] = createSignal<CredentialModal | undefined>(resetModal);
  const action = createSettingsAction({
    fallbackError: t("common.unexpectedError"),
    scope: () => `${props.projectID}:${props.active}`,
  });

  const queryScope = createMemo<ReleaseScope | undefined>(() =>
    props.active && props.projectID
      ? { projectID: props.projectID, refreshTick: props.refreshTick ?? 0 }
      : undefined,
  );
  const releases = createLiveQuery<ReleaseSettingsView, ReleaseScope>({
    scope: queryScope,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "releases",
      resourceId: projectID,
    }),
    staleCacheKey: ({ projectID }) => `releases:project:${projectID}`,
    fetch: ({ projectID }, signal) =>
      getProjectReleases({ data: projectID, ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsOps.releaseDetailsUnavailable"),
    formatError: () => t("settingsOps.releaseDetailsUnavailable"),
  });

  const run = (execute: () => Promise<string | undefined>) => {
    const startScope = untrack(queryScope);
    const isCurrent = () => !action.disposed() && untrack(queryScope) === startScope;
    void action.run(
      async () => {
        try {
          const msg = await execute();
          if (isCurrent()) await releases.reload();
          return msg;
        } catch (cause) {
          throw cause instanceof APIRequestError ? cause : new Error(t("common.unexpectedError"));
        }
      },
      { isCurrent, notice: (msg) => msg },
    );
  };

  const confirmAndRun = (
    spec: Omit<ConfirmSpec, "onConfirm">,
    execute: () => Promise<string | undefined>,
  ) =>
    setConfirm({
      ...spec,
      onConfirm: () =>
        run(async () => {
          const msg = await execute();
          setConfirm(undefined);
          return msg;
        }),
    });

  const view = releases.data;
  const activePublication = createMemo(() =>
    Boolean(view()?.releases.some((r) => !r.endedAt && !["published", "failed"].includes(r.state))),
  );
  const versionError = createMemo(() =>
    version() && !releaseVersion.safeParse(version()).success
      ? "Use a stable version such as 1.4.0, without a v prefix."
      : view()?.releases.some((r) => r.version === version())
        ? "This version is already reserved. Choose a new version."
        : "",
  );
  const publishReady = createMemo(() => {
    const v = view();
    return Boolean(
      v?.canPublish &&
        v.candidateSHA &&
        !releases.error() &&
        !v.configurationError &&
        (!v.contract || v.configured) &&
        !activePublication(),
    );
  });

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
    confirm,
    setConfirm,
    credential,
    closeCredential: () => setCredential(undefined),
    toggleCredentialReveal: () =>
      setCredential((c) => (c ? { ...c, revealed: !c.revealed } : undefined)),
    busy: action.busy,
    error: action.error,
    notice: action.notice,
    activePublication,
    versionError,
    versionHint: () => Boolean(!version() && publishReady()),
    canReview: () => Boolean(publishReady() && version() && !versionError()),
    requestPublish: (commitSHA: string, onPublished: () => void) => {
      if (!untrack(() => Boolean(publishReady() && version() && !versionError()))) return;
      const [ver, relNotes, commandID] = [version(), notes(), crypto.randomUUID()];
      confirmAndRun(
        {
          title: t("settingsOps.releaseConfirmPublishTitle", { version: ver }),
          body: t("settingsOps.releaseConfirmPublishWarning"),
          cancel: t("settingsOps.releaseEditVersionBtn"),
          confirm: t("settingsOps.releasePublishVersionBtn", { version: ver }),
        },
        async () => {
          await publishProjectRelease({
            data: {
              id: props.projectID,
              input: { version: ver, commitSHA, notes: relNotes, commandID },
            },
          });
          setVersion("");
          setNotes("");
          onPublished();
          return "Publication requested. Check Release history for its outcome.";
        },
      );
    },
    reconcileRelease: (id: string) =>
      run(async () => {
        await reconcileProjectRelease({ data: { projectId: props.projectID, id } });
        return t("settingsOps.releaseCheckOutcomeBtn");
      }),
    requestEndAttempt: (id: string) =>
      confirmAndRun(
        {
          title: t("settingsOps.releaseEndAttemptTitle"),
          body: t("settingsOps.releaseEndAttemptWarning"),
          cancel: t("settingsOps.releaseKeepAttemptBtn"),
          confirm: t("settingsOps.releaseConfirmEndAttemptBtn"),
        },
        async () => {
          await endProjectPublication({ data: { projectId: props.projectID, id } });
          return undefined;
        },
      ),
    submitAccess: (onCreated: () => void) =>
      run(async () => {
        const result = await createReleaseAccess({
          data: {
            id: props.projectID,
            input: { commandID: crypto.randomUUID(), name: name(), scope: scope() },
          },
        });
        setCredential({ ...result, revealed: false });
        setName("");
        onCreated();
        return undefined;
      }),
    requestRotation: (id: string, grantName: string) => {
      const commandID = crypto.randomUUID();
      confirmAndRun(
        {
          title: t("settingsOps.releaseRotateConfirmTitle", { name: grantName }),
          body: t("settingsOps.releaseRotateConfirmDesc"),
          cancel: t("settingsOps.releaseKeepCredentialBtn"),
          confirm: t("settingsOps.releaseConfirmRotationBtn"),
        },
        async () => {
          const res = await rotateReleaseAccess({
            data: { projectId: props.projectID, id, input: commandID },
          });
          setCredential({ ...res, revealed: false });
          return undefined;
        },
      );
    },
    requestRevocation: (id: string, grantName: string) =>
      confirmAndRun(
        {
          title: t("settingsOps.releaseRevokeConfirmTitle", { name: grantName }),
          body: t("settingsOps.releaseRevokeConfirmDesc"),
          cancel: t("common.keepAccess"),
          confirm: t("settingsOps.releaseConfirmRevocationBtn"),
        },
        async () => {
          await revokeReleaseAccess({ data: { projectId: props.projectID, id } });
          return undefined;
        },
      ),
  };
}

export type ReleaseSettingsState = ReturnType<typeof createReleaseSettingsState>;
