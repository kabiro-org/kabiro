import { createSignal, onCleanup, untrack } from "solid-js";
import { type ReleaseSettingsView, releaseVersion } from "#domain/project";
import { formatDate, type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import {
  createReleaseAccess,
  endProjectPublication,
  getProjectReleases,
  publishProjectRelease,
  reconcileProjectRelease,
  revokeReleaseAccess,
  rotateReleaseAccess,
} from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { APIRequestError } from "../../shared/api-client";
import { createSettingsAction } from "../../shared/settings-action";

export type Release = ReleaseSettingsView["releases"][number];
export type ReleaseGrant = ReleaseSettingsView["access"][number];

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

type AccessCommand = { commandID: string; name: string; scope: "git" | "packages" };

const UNCONFIRMED_ERROR = "Release command outcome is unconfirmed. Refresh before trying again.";

const stateLabelKeys: Record<Release["state"], TranslationKey> = {
  pending: "settingsOps.releaseStatePending",
  dispatching: "settingsOps.releaseStateDispatching",
  running: "settingsOps.releaseStateRunning",
  checking: "settingsOps.releaseStateChecking",
  publishing: "common.publishing",
  published: "common.published",
  failed: "common.chatActivityFailed",
  uncertain: "settingsOps.releaseStateUncertain",
};

export const releaseStatus = (release: Release) => {
  const status = t(stateLabelKeys[release.state]);
  return release.endedAt ? t("settingsOps.releaseStatusEnded", { status }) : status;
};

export const releaseDateLabel = (value: string) =>
  formatDate(value, { day: "numeric", month: "short", year: "numeric" });

export function focusDecision(trigger: HTMLElement) {
  const entry = trigger.closest("li, dialog");
  queueMicrotask(() => {
    const decision = entry?.querySelector<HTMLElement>(".release-confirmation");
    decision?.querySelector<HTMLElement>("h4")?.focus();
    decision?.scrollIntoView({ block: "nearest" });
  });
}

export function createReleaseSettingsState(props: { projectID: string; active: boolean }) {
  const [version, setVersion] = createSignal("");
  const [notes, setNotes] = createSignal("");
  const [name, setName] = createSignal("");
  const [scope, setScope] = createSignal<"git" | "packages">("git");
  const [dialog, setDialog] = createSignal<ReleaseDialog>({ kind: "none" });
  const action = createSettingsAction({ fallbackError: UNCONFIRMED_ERROR });

  let generation = 0;
  let shownProject = "";
  let accessCommand: AccessCommand | undefined;

  onCleanup(() => {
    generation++;
  });

  const releases = createLiveQuery<ReleaseSettingsView>({
    scope: () => (props.active && props.projectID ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "releases", resourceId: projectId }),
    staleCacheKey: (id) => `releases:project:${id}`,
    fetch: (projectID, signal) =>
      serverCall(getProjectReleases({ data: [projectID], ...(signal ? { signal } : {}) })),
    fallbackError: "Could not refresh releases. Refresh to try again.",
    formatError: () => "Could not refresh releases. Refresh to try again.",
  });
  const view = releases.data;
  const loadError = releases.error;

  function runAction(execute: (current: () => boolean) => Promise<string | undefined>) {
    const epoch = generation;
    const isCurrent = () => !action.disposed() && epoch === generation;
    void action.run(
      async () => {
        try {
          const nextNotice = await execute(isCurrent);
          if (isCurrent()) await releases.reload();
          return nextNotice;
        } catch (cause) {
          throw cause instanceof APIRequestError ? cause : new Error(UNCONFIRMED_ERROR);
        }
      },
      { isCurrent, notice: (msg) => msg },
    );
  }

  createChangeEffect(
    () => [props.projectID, props.active] as const,
    ([projectID]) => {
      generation++;
      setDialog({ kind: "none" });
      accessCommand = undefined;
      if (shownProject !== projectID) {
        shownProject = projectID;
        setVersion("");
        setNotes("");
        setName("");
        action.reset();
      }
    },
  );

  const activePublication = () =>
    Boolean(
      view()?.releases.some(
        (item) => !item.endedAt && !["published", "failed"].includes(item.state),
      ),
    );

  const versionError = () =>
    version() && !releaseVersion.safeParse(version()).success
      ? "Use a stable version such as 1.4.0, without a v prefix."
      : view()?.releases.some((item) => item.version === version())
        ? "This version is already reserved. Choose a new version."
        : "";

  const publishReady = () =>
    Boolean(
      view()?.canPublish &&
        view()?.candidateSHA &&
        !loadError() &&
        !view()?.configurationError &&
        (!view()?.contract || view()?.configured) &&
        !activePublication(),
    );

  const versionHint = () => Boolean(!version() && publishReady());
  const canReview = () => Boolean(publishReady() && version() && !versionError());

  const showCredential = (result: { username: string; token: string | null }) =>
    setDialog({
      kind: "show-credential",
      username: result.username,
      token: result.token,
      revealed: false,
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
    loadError,
    dialog,
    setDialog,
    busy: action.busy,
    error: action.error,
    notice: action.notice,
    activePublication,
    versionError,
    versionHint,
    canReview,
    refresh: () => runAction(async () => undefined),
    reviewPublication: (commitSHA: string) => {
      if (!untrack(canReview)) return;
      setDialog({
        kind: "confirm-publish",
        version: version(),
        commitSHA,
        notes: notes(),
        commandID: crypto.randomUUID(),
      });
    },
    confirmPublish: (pending: Extract<ReleaseDialog, { kind: "confirm-publish" }>) =>
      runAction(async (current) => {
        await serverCall(
          publishProjectRelease({
            data: [
              props.projectID,
              {
                version: pending.version,
                commitSHA: pending.commitSHA,
                notes: pending.notes,
                commandID: pending.commandID,
              },
            ],
          }),
        );
        if (!current()) return undefined;
        setDialog({ kind: "none" });
        setVersion("");
        setNotes("");
        return "Publication requested. Check Release history for its outcome.";
      }),
    reconcileRelease: (releaseID: string) =>
      runAction(async (current) => {
        await serverCall(reconcileProjectRelease({ data: [props.projectID, releaseID] }));
        return current() ? "Outcome checked. No new run was started." : undefined;
      }),
    confirmEndAttempt: (releaseID: string) =>
      runAction(async (current) => {
        await serverCall(endProjectPublication({ data: [props.projectID, releaseID] }));
        if (current()) setDialog({ kind: "none" });
        return undefined;
      }),
    submitAccess: () =>
      runAction(async (current) => {
        setDialog({ kind: "none" });
        if (accessCommand?.name !== name() || accessCommand?.scope !== scope()) {
          accessCommand = { commandID: crypto.randomUUID(), name: name(), scope: scope() };
        }
        const result = await serverCall(
          createReleaseAccess({ data: [props.projectID, accessCommand] }),
        );
        if (!current()) return undefined;
        accessCommand = undefined;
        showCredential(result);
        setName("");
        return undefined;
      }),
    confirmRotation: (grantID: string, commandID: string) =>
      runAction(async (current) => {
        const result = await serverCall(
          rotateReleaseAccess({ data: [props.projectID, grantID, commandID] }),
        );
        if (!current()) return undefined;
        showCredential(result);
        return "Old access revoked. Install the replacement credential in the consumer.";
      }),
    confirmRevocation: (grantID: string) =>
      runAction(async (current) => {
        await serverCall(revokeReleaseAccess({ data: [props.projectID, grantID] }));
        if (!current()) return undefined;
        setDialog({ kind: "none" });
        return "Read access revoked. Already downloaded content cannot be recalled.";
      }),
    toggleCredentialReveal: () =>
      setDialog((current) =>
        current.kind === "show-credential" ? { ...current, revealed: !current.revealed } : current,
      ),
  };
}

export type ReleaseSettingsState = ReturnType<typeof createReleaseSettingsState>;
