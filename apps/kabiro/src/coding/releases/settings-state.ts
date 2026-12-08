import { createEffect, createMemo, createSignal, untrack } from "solid-js";
import { type ReleaseSettingsView, releaseVersion } from "#domain/project/release";
import { zeroQueries } from "#zero-schema";
import { useZeroQuery } from "#zero-solid";
import { APIRequestError } from "../../shared/api-client";
import { formatDate, type TranslationKey, t } from "../../app/i18n/client";
import {
  createReleaseAccess,
  endProjectPublication,
  getProjectReleases,
  publishProjectRelease,
  reconcileProjectRelease,
  revokeReleaseAccess,
  rotateReleaseAccess,
} from "../../platform/server-functions/releases";
import { serverCall } from "../../platform/server-functions/result";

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

type ReleaseCommandState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "error"; message: string }
  | { kind: "notice"; message: string };

type AccessCommand = { commandID: string; name: string; scope: "git" | "packages" };

const stateLabelKeys: Record<Release["state"], TranslationKey> = {
  pending: "settingsOps.releaseStatePending",
  dispatching: "settingsOps.releaseStateDispatching",
  running: "settingsOps.releaseStateRunning",
  checking: "settingsOps.releaseStateChecking",
  publishing: "settingsOps.releaseStatePublishing",
  published: "settingsOps.releaseStatePublished",
  failed: "settingsOps.releaseStateFailed",
  uncertain: "settingsOps.releaseStateUncertain",
};

export const releaseStatus = (release: Release) => {
  const status = t(stateLabelKeys[release.state]);
  return release.endedAt ? t("settingsOps.releaseStatusEnded", { status }) : status;
};

export const releaseDateLabel = (value: string) =>
  formatDate(value, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

export function focusDecision(trigger: HTMLElement) {
  const entry = trigger.closest("li, dialog");
  queueMicrotask(() => {
    const decision = entry?.querySelector<HTMLElement>(".release-confirmation");
    decision?.querySelector<HTMLElement>("h4")?.focus();
    decision?.scrollIntoView({ block: "nearest" });
  });
}

export function createReleaseSettingsState(props: { projectID: string; active: boolean }) {
  const [view, setView] = createSignal<ReleaseSettingsView>();
  const [version, setVersion] = createSignal("");
  const [notes, setNotes] = createSignal("");
  const [name, setName] = createSignal("");
  const [scope, setScope] = createSignal<"git" | "packages">("git");
  const [loadError, setLoadError] = createSignal("");
  const [dialog, setDialog] = createSignal<ReleaseDialog>({ kind: "none" });
  const [command, setCommand] = createSignal<ReleaseCommandState>({ kind: "idle" });

  let alive = true;
  let generation = 0;
  let readSequence = 0;
  let shownProject = "";
  let accessCommand: AccessCommand | undefined;
  let lastZeroReleasesSignature = "";

  const busy = () => command().kind === "busy";
  const error = () => {
    const current = command();
    return current.kind === "error" ? current.message : "";
  };
  const notice = () => {
    const current = command();
    return current.kind === "notice" ? current.message : "";
  };

  async function load(projectID = props.projectID, signal?: AbortSignal) {
    const current = generation;
    const sequence = ++readSequence;
    try {
      const value = await serverCall(
        getProjectReleases({ data: [projectID], ...(signal ? { signal } : {}) }),
      );
      if (!alive || current !== generation || sequence !== readSequence || signal?.aborted) return;
      setView(value);
      setLoadError("");
    } catch {
      if (alive && current === generation && sequence === readSequence)
        setLoadError("Could not refresh releases. Refresh to try again.");
    }
  }

  async function runAction(execute: (current: () => boolean) => Promise<string | undefined>) {
    if (busy()) return;
    const epoch = generation;
    const current = () => alive && epoch === generation;
    setCommand({ kind: "busy" });
    try {
      const nextNotice = await execute(current);
      if (current()) await load();
      if (current()) {
        setCommand(nextNotice ? { kind: "notice", message: nextNotice } : { kind: "idle" });
      }
    } catch (cause) {
      if (current()) {
        setCommand({
          kind: "error",
          message:
            cause instanceof APIRequestError
              ? cause.message
              : "Release command outcome is unconfirmed. Refresh before trying again.",
        });
      }
    }
  }

  const zeroReleases = useZeroQuery(() =>
    props.active && props.projectID
      ? zeroQueries.releases.byProject({ projectId: props.projectID })
      : null,
  );
  const zeroMemberships = useZeroQuery(() =>
    props.active && props.projectID ? zeroQueries.memberships.list() : null,
  );
  const zeroReleasesSignature = createMemo(() => {
    if (!props.active || !props.projectID) return "";
    const releases = (zeroReleases.data() ?? [])
      .map(
        (item) =>
          `${item.id}:${item.state}:${item.publishedAt ?? ""}:${item.endedAt ?? ""}:${item.runId ?? ""}:${item.failure ?? ""}`,
      )
      .join("|");
    const membership = (zeroMemberships.data() ?? [])
      .filter((item) => item.projectId === props.projectID)
      .map((item) => `${item.role}:${item.manageProject}`)
      .join("|");
    return `${props.projectID}::${releases}#${membership}`;
  });

  createEffect(
    () => [props.projectID, props.active] as const,
    ([projectID, active]) => {
      generation++;
      alive = true;
      lastZeroReleasesSignature = "";
      setDialog({ kind: "none" });
      accessCommand = undefined;
      if (shownProject !== projectID) {
        shownProject = projectID;
        setView(undefined);
        setVersion("");
        setNotes("");
        setName("");
        setLoadError("");
        setCommand({ kind: "idle" });
      } else if (untrack(command).kind === "busy") {
        setCommand({ kind: "idle" });
      }
      if (!active) return;
      void load(projectID);
      return () => {
        alive = false;
        generation++;
      };
    },
  );

  createEffect(zeroReleasesSignature, (signature) => {
    if (!signature) return;
    if (!lastZeroReleasesSignature) {
      lastZeroReleasesSignature = signature;
      return;
    }
    if (signature !== lastZeroReleasesSignature) {
      lastZeroReleasesSignature = signature;
      void load(untrack(() => props.projectID));
    }
  });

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

  // Only the empty version is explained here; every other blocker has its own message.
  const versionHint = () => Boolean(!version() && publishReady());
  const canReview = () => Boolean(publishReady() && version() && !versionError());

  function refresh() {
    void runAction(async () => undefined);
  }

  function reviewPublication(commitSHA: string) {
    if (!untrack(canReview)) return;
    setDialog({
      kind: "confirm-publish",
      version: version(),
      commitSHA,
      notes: notes(),
      commandID: crypto.randomUUID(),
    });
  }

  function confirmPublish(pending: Extract<ReleaseDialog, { kind: "confirm-publish" }>) {
    void runAction(async (current) => {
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
    });
  }

  function reconcileRelease(releaseID: string) {
    void runAction(async (current) => {
      await serverCall(reconcileProjectRelease({ data: [props.projectID, releaseID] }));
      return current() ? "Outcome checked. No new run was started." : undefined;
    });
  }

  function confirmEndAttempt(releaseID: string) {
    void runAction(async (current) => {
      await serverCall(endProjectPublication({ data: [props.projectID, releaseID] }));
      if (current()) setDialog({ kind: "none" });
      return undefined;
    });
  }

  function submitAccess() {
    void runAction(async (current) => {
      setDialog({ kind: "none" });
      if (accessCommand?.name !== name() || accessCommand?.scope !== scope()) {
        accessCommand = {
          commandID: crypto.randomUUID(),
          name: name(),
          scope: scope(),
        };
      }
      const result = await serverCall(
        createReleaseAccess({ data: [props.projectID, accessCommand] }),
      );
      if (!current()) return undefined;
      accessCommand = undefined;
      setDialog({
        kind: "show-credential",
        username: result.username,
        token: result.token,
        revealed: false,
      });
      setName("");
      return undefined;
    });
  }

  function confirmRotation(grantID: string, commandID: string) {
    void runAction(async (current) => {
      const result = await serverCall(
        rotateReleaseAccess({ data: [props.projectID, grantID, commandID] }),
      );
      if (!current()) return undefined;
      setDialog({
        kind: "show-credential",
        username: result.username,
        token: result.token,
        revealed: false,
      });
      return "Old access revoked. Install the replacement credential in the consumer.";
    });
  }

  function confirmRevocation(grantID: string) {
    void runAction(async (current) => {
      await serverCall(revokeReleaseAccess({ data: [props.projectID, grantID] }));
      if (!current()) return undefined;
      setDialog({ kind: "none" });
      return "Read access revoked. Already downloaded content cannot be recalled.";
    });
  }

  function toggleCredentialReveal() {
    setDialog((current) =>
      current.kind === "show-credential" ? { ...current, revealed: !current.revealed } : current,
    );
  }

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
    busy,
    error,
    notice,
    activePublication,
    versionError,
    versionHint,
    canReview,
    refresh,
    reviewPublication,
    confirmPublish,
    reconcileRelease,
    confirmEndAttempt,
    submitAccess,
    confirmRotation,
    confirmRevocation,
    toggleCredentialReveal,
  };
}

export type ReleaseSettingsState = ReturnType<typeof createReleaseSettingsState>;
