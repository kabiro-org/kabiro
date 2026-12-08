import type { JSX } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";
import type { SkillRevision } from "#domain/conversation/skills";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import { t } from "../../app/i18n/client";
import { SettingsDialog } from "../../app/ui/settings-dialog";

type RevisionDetailsProps = {
  revision: SkillRevision;
  onCheckUpdate?: (() => void) | undefined;
  busy?: boolean | undefined;
  expanded?: boolean | undefined;
  reading?: boolean | undefined;
};

export function SkillDialogRow(props: {
  class: string;
  rowTitle: string;
  rowSubtitle: JSX.Element;
  buttonLabel: string;
  dialogTitle: string;
  dialogSubtitle?: string;
  children: JSX.Element;
}) {
  const [open, setOpen] = createSignal(false);
  return (
    <section class={props.class}>
      <div class="settings-rows">
        <div class="settings-row">
          <div class="settings-row-copy">
            <strong>{props.rowTitle}</strong>
            <small>{props.rowSubtitle}</small>
          </div>
          <div class="settings-row-control">
            <button type="button" class="quiet-button" onClick={() => setOpen(true)}>
              {props.buttonLabel}
            </button>
          </div>
        </div>
      </div>
      <SettingsDialog
        open={open()}
        title={props.dialogTitle}
        subtitle={props.dialogSubtitle}
        wide
        onClose={() => setOpen(false)}
        footer={
          <button type="button" class="primary-button" onClick={() => setOpen(false)}>
            {t("common.done")}
          </button>
        }
      >
        {props.children}
      </SettingsDialog>
    </section>
  );
}

export function SkillRevisionDetails(props: RevisionDetailsProps) {
  return (
    <Show
      when={props.reading}
      fallback={
        <section class="skill-details mt-5 [&>:is(details,a,button)]:mt-3">
          <h4 class="m-0! text-sm font-semibold!">
            {t("settingsOps.skillsInstructionsAndSource")}
          </h4>
          <MarkdownReader
            value={props.revision.content.instructions}
            label={t("settingsOps.skillsInstructionsAria")}
            class="skill-instructions mt-4 max-w-[65ch] leading-[var(--leading-body)] [&>*+*]:mt-3 [&_:is(h1,h2,h3,h4)]:mt-5 [&_:is(h1,h2,h3,h4)]:text-md [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(ul,ol)]:pl-5"
          />
          <SkillSource {...props} />
        </section>
      }
    >
      <section class="skill-reading mx-auto w-full max-w-[65ch] [&>h4]:text-lg">
        <h4>{t("settingsOps.skillsInstructionsTitle")}</h4>
        <MarkdownReader
          value={props.revision.content.instructions}
          label={t("settingsOps.skillsInstructionsAria")}
          class="skill-instructions mt-4 max-w-[65ch] leading-[1.8] [&>*+*]:mt-4 [&_:is(h1,h2,h3,h4)]:mt-5 [&_:is(h1,h2,h3,h4)]:text-md [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(ul,ol)]:pl-5"
        />
      </section>
    </Show>
  );
}

export function SkillRevisionSource(props: RevisionDetailsProps) {
  return (
    <SkillDialogRow
      class="settings-section skill-details skill-revision-source mx-auto mt-5 w-full max-w-[65ch] [&>:is(details,a,button)]:mt-3"
      rowTitle={t("settingsOps.skillsSourceFilesVersionTitle")}
      rowSubtitle={
        <>
          {t("settingsOps.skillsVersionHeading", { version: props.revision.revision })} ·{" "}
          <code>/{props.revision.content.key}</code>
        </>
      }
      buttonLabel={t("settingsOps.skillsInspectSourceBtn")}
      dialogTitle={t("settingsOps.skillsSourceFilesVersionTitle")}
      dialogSubtitle={t("settingsOps.skillsSourceFilesVersionSubtitle", {
        version: props.revision.revision,
        key: props.revision.content.key,
      })}
    >
      <SkillSource {...props} />
    </SkillDialogRow>
  );
}

function SkillSource(props: RevisionDetailsProps) {
  return (
    <div class="skill-source-flat">
      <For each={props.revision.content.references}>
        {(file) => (
          <section>
            <h4>{file.path}</h4>
            <pre>{file.body}</pre>
          </section>
        )}
      </For>
      <For each={props.revision.content.files}>
        {(file) => (
          <section>
            <h4>{file.path}</h4>
            <pre>
              {file.encoding === "utf8"
                ? file.body
                : t("settingsOps.skillsBinaryAssetChars", { count: file.body.length })}
            </pre>
          </section>
        )}
      </For>
      <Show when={props.revision.content.origin}>
        {(origin) => (
          <section>
            <h4>{t("settingsOps.skillsOriginHeading")}</h4>
            <a href={origin().repository} target="_blank" rel="noopener noreferrer">
              {origin().repository}
            </a>
            <p>
              {t("settingsOps.skillsOriginMeta", {
                commit: origin().commit,
                path: origin().path,
                licence: origin().licence,
              })}
            </p>
            <Show when={props.onCheckUpdate}>
              <button
                type="button"
                class="quiet-button"
                disabled={props.busy}
                onClick={() => props.onCheckUpdate?.()}
              >
                {t("settingsOps.skillsCheckSourceUpdatesBtn")}
              </button>
            </Show>
            <h4>{t("settingsOps.skillsLicenceHeading")}</h4>
            <pre>{origin().licenceText}</pre>
          </section>
        )}
      </Show>
      <Show when={props.revision.content.review}>
        <p>{props.revision.content.review?.adaptations}</p>
      </Show>
      <Show when={props.revision.content.sourceSkill}>
        <section>
          <h4>{t("settingsOps.skillsOriginalSkillMd")}</h4>
          <pre>{props.revision.content.sourceSkill}</pre>
        </section>
      </Show>
    </div>
  );
}
