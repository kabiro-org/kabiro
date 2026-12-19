import { createUniqueId, Show } from "solid-js";
import type { RepositoryMirror } from "#domain/project";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { describeMirrorStatus, formatMirrorTimestamp, type MirrorDraftState } from "./mirror-state";

export function MirrorTargetCard(props: {
  mirror: RepositoryMirror;
  confirming: boolean;
  busy: boolean;
  onStartRemove(): void;
  onCancelRemove(): void;
  onConfirmRemove(): void;
}) {
  return (
    <section
      class="repository-mirror-target grid gap-3 min-w-0 border-t border-line-subtle pt-4 [&>button]:justify-self-start"
      aria-label={t("settingsOps.mirrorTargetAria", { url: props.mirror.targetURL })}
    >
      <p class="repository-mirror-url font-medium">{props.mirror.targetURL}</p>
      <p role="status">{describeMirrorStatus(props.mirror)}</p>
      <dl class="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 [&_dd]:m-0 [&_dd]:[overflow-wrap:anywhere]">
        <dt>{t("settingsOps.mirrorFactLastAttempt")}</dt>
        <dd>{formatMirrorTimestamp(props.mirror.lastAttempt)}</dd>
        <dt>{t("settingsOps.mirrorFactAfterPushes")}</dt>
        <dd>{props.mirror.syncOnCommit ? t("common.enabled") : t("common.disabled")}</dd>
        <dt>{t("settingsOps.mirrorFactInterval")}</dt>
        <dd>
          {props.mirror.interval === "1h0m0s"
            ? t("settingsOps.mirrorIntervalHourly")
            : props.mirror.interval}
        </dd>
        <dt>{t("settingsOps.mirrorFactBranches")}</dt>
        <dd>{props.mirror.branchFilter || t("settingsOps.mirrorAllBranchesAndTags")}</dd>
      </dl>
      <Show
        when={props.confirming}
        fallback={
          <button
            type="button"
            class="quiet-button justify-self-start"
            disabled={props.busy}
            onClick={() => props.onStartRemove()}
          >
            {t("settingsOps.mirrorRemoveBtn")}
          </button>
        }
      >
        <p>{t("settingsOps.mirrorRemoveWarning")}</p>
        <div class="control-actions">
          <button
            type="button"
            class="quiet-button"
            disabled={props.busy}
            onClick={() => props.onCancelRemove()}
          >
            {t("settingsOps.mirrorKeepBtn")}
          </button>
          <button
            type="button"
            class="danger-button"
            disabled={props.busy}
            onClick={() => props.onConfirmRemove()}
          >
            {t("common.confirmRemoval")}
          </button>
        </div>
      </Show>
    </section>
  );
}

export function MirrorAddForm(props: {
  draft: MirrorDraftState;
  busy: boolean;
  canCancel: boolean;
  targetRef(element: HTMLInputElement): void;
  onChange(patch: Partial<MirrorDraftState>): void;
  onCancel(): void;
  onSubmit(event: SubmitEvent): void;
}) {
  const tokenHelpID = `mirror-token-${createUniqueId()}`;
  return (
    <form
      class="repository-mirror-form grid gap-3 min-w-0 border-t border-line-subtle pt-4"
      aria-label={t("settingsOps.mirrorAddFormTitle")}
      onSubmit={(event) => props.onSubmit(event)}
    >
      <h3 class="m-0 text-md font-semibold tracking-[-0.01em]">
        {t("settingsOps.mirrorAddFormTitle")}
      </h3>
      <p>{t("settingsOps.mirrorAddFormDesc")}</p>
      <label class="control-field">
        {t("settingsOps.mirrorTargetUrlLabel")}
        <Input
          ref={props.targetRef}
          type="url"
          required
          autocomplete="off"
          placeholder="https://github.com/team/project.git"
          value={props.draft.target}
          disabled={props.busy}
          onValueChange={(target) => props.onChange({ target, confirmed: false })}
        />
      </label>
      <div class="repository-mirror-access grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
        <label class="control-field">
          {t("settingsOps.mirrorGitUsernameLabel")}
          <Input
            required
            autocomplete="off"
            value={props.draft.username}
            disabled={props.busy}
            onValueChange={(username) => props.onChange({ username })}
          />
        </label>
        <label class="control-field">
          {t("settingsOps.releaseAccessTokenLabel")}
          <Input
            type="password"
            required
            autocomplete="new-password"
            spellcheck={false}
            aria-describedby={tokenHelpID}
            value={props.draft.token}
            disabled={props.busy}
            onValueChange={(token) => props.onChange({ token })}
          />
        </label>
      </div>
      <p id={tokenHelpID} class="repository-mirror-help max-w-[70ch] text-ink-muted text-sm">
        {t("settingsOps.mirrorTokenHelp")}
      </p>
      <label class="control-check">
        <Checkbox
          required
          checked={props.draft.confirmed}
          disabled={props.busy}
          onCheckedChange={(checked) => props.onChange({ confirmed: checked === true })}
        />
        {t("settingsOps.mirrorConfirmOverwrite")}
      </label>
      <div class="control-actions">
        <Show when={props.canCancel}>
          <button
            type="button"
            class="quiet-button"
            disabled={props.busy}
            onClick={() => props.onCancel()}
          >
            {t("common.cancel")}
          </button>
        </Show>
        <button
          type="submit"
          class="primary-button"
          disabled={props.busy || !props.draft.token || !props.draft.confirmed}
        >
          {t("settingsOps.mirrorAddBtn")}
        </button>
      </div>
    </form>
  );
}
