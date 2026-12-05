import { Show } from "solid-js";
import type { SkillScope } from "#domain/conversation/skill-library";
import { t } from "../i18n/client";
import { SkillImportPanel } from "./import-panel";
import type { SkillEditorDraft } from "./library-state";
import { SkillRevisionEditor } from "./revision-editor";

export function SkillLibraryWorkflowScreens(props: {
  editorOpen: boolean;
  importing: boolean;
  draft: SkillEditorDraft | undefined;
  defaultScope?: SkillScope;
  projectId: string | undefined;
  canManageProject: boolean;
  canManageSystem: boolean;
  onCancelEditor: () => void;
  onDiscardDraft: () => void;
  onSaved: (saved: { libraryId: string; revisionId: string; scope: SkillScope }) => void;
  onCancelImport: () => void;
  onImportPreview: (preview: SkillEditorDraft) => void;
}) {
  return (
    <>
      <div
        class="skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
        hidden={!props.editorOpen}
      >
        <Show keyed when={props.draft}>
          {(editor) => (
            <SkillRevisionEditor
              content={editor.content}
              entry={editor.entry}
              warnings={editor.warnings}
              scope={editor.entry?.scope ?? props.defaultScope ?? "personal"}
              projectId={props.projectId}
              canManageProject={props.canManageProject}
              canManageSystem={props.canManageSystem}
              onCancel={props.onCancelEditor}
              onDiscard={props.onDiscardDraft}
              onSaved={props.onSaved}
            />
          )}
        </Show>
      </div>
      <div
        class="skill-editor-screen min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-1 [scrollbar-color:var(--line-strong)_transparent] [scrollbar-width:thin] [&[hidden]]:hidden!"
        hidden={!props.importing}
      >
        <SkillImportPanel onCancel={props.onCancelImport} onPreview={props.onImportPreview} />
      </div>
    </>
  );
}

export function SkillLibraryFeedback(props: {
  statusText: string;
  error: string;
  disabled: boolean;
  onReload: () => void;
}) {
  return (
    <>
      <p role="status" class="skill-library-status text-ink-muted not-empty:mt-3">
        {props.statusText}
      </p>
      <Show when={props.error}>
        <div class="skill-library-error mt-3 flex flex-wrap items-center gap-3 text-danger">
          <p role="alert">{props.error}</p>
          <button
            type="button"
            class="quiet-button"
            disabled={props.disabled}
            onClick={props.onReload}
          >
            {t("settingsOps.skillsReloadLibrary")}
          </button>
        </div>
      </Show>
    </>
  );
}
