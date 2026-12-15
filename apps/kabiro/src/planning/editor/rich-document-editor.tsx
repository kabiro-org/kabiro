import { createSignal, onSettled, Show, untrack } from "solid-js";
import { createChangeEffect } from "../../app/realtime/reads";
import { AttachmentPicker, type AttachmentPickerHandle } from "../attachments/ui";
import { DocumentBlockControls } from "./document-block-controls";
import { createDocumentEditor } from "./document-editor";
import type { DocumentBlockState, DocumentEditor } from "./document-model";

export type RichDocumentSurfaceProps = {
  value: string;
  label: string;
  field: string;
  editable: boolean;
  placeholder?: string | undefined;
  emptyLineHint?: (() => string) | undefined;
  class: string;
  onElement?(element: HTMLElement): void;
  onEditor?(element: HTMLElement, handle: DocumentEditor): void;
  onFocus(element: HTMLElement): void;
  onInput(value: string, element: HTMLElement): void;
  onKeyDown(event: KeyboardEvent, element: HTMLElement): void;
  onSelection(element: HTMLElement): void;
  attachmentDraftId?: string | undefined;
  attachmentScopeKey?: string | undefined;
};

export default function RichDocumentEditor(props: RichDocumentSurfaceProps) {
  const [editor, setEditor] = createSignal<DocumentEditor>();
  let root: HTMLDivElement | undefined;
  let host: HTMLDivElement | undefined;
  let attachments: AttachmentPickerHandle | undefined;
  const [block, setBlock] = createSignal<DocumentBlockState>();
  createChangeEffect(
    () => ({
      instance: editor(),
      value: props.value,
      editable: props.editable,
      label: props.label,
      field: props.field,
      placeholder: props.placeholder,
      onElement: props.onElement,
      onEditor: props.onEditor,
    }),
    (cur, prev) => {
      const { instance } = cur;
      if (!instance) return;
      if (!prev || prev.instance !== instance || prev.value !== cur.value)
        instance.value(cur.value);
      if (!prev || prev.instance !== instance || prev.editable !== cur.editable)
        instance.editable(cur.editable);
      if (
        !prev ||
        prev.instance !== instance ||
        prev.label !== cur.label ||
        prev.field !== cur.field ||
        prev.placeholder !== cur.placeholder ||
        prev.onElement !== cur.onElement ||
        prev.onEditor !== cur.onEditor
      ) {
        instance.element.setAttribute("aria-label", cur.label);
        instance.element.dataset["field"] = cur.field;
        instance.element.dataset["placeholder"] = cur.placeholder ?? "";
        cur.onElement?.(instance.element);
        cur.onEditor?.(instance.element, instance);
      }
    },
  );
  // Read lazy JSX properties in the component owner, never for the first time
  // inside onSettled, where Solid cannot create their compiler-generated memos.
  const initial = untrack(() => ({
    value: props.value,
    editable: props.editable,
    label: props.label,
    className: `${props.class}${props.editable ? " inline-editor-surface" : ""}`,
    field: props.field,
    ...(props.placeholder ? { placeholder: props.placeholder } : {}),
  }));
  onSettled(() => {
    if (!host || !root) return;
    // The engine is mounted once. Value, permissions and accessibility metadata
    // above remain reactive; event callbacks read their current handlers.
    const instance = createDocumentEditor({
      host,
      ...initial,
      emptyLineHint: props.emptyLineHint,
      onFocus: (element) => props.onFocus(element),
      onInput: (value, element) => props.onInput(value, element),
      onKeyDown: (event, element) => props.onKeyDown(event, element),
      onSelection: (element) => props.onSelection(element),
      onBlock: setBlock,
      onChooseAttachment: (imagesOnly) => attachments?.choose(imagesOnly),
    });
    setEditor(instance);
    return () => {
      instance.destroy();
    };
  });
  return (
    <div class="rich-editor-host relative" ref={root}>
      <div ref={host} />
      <DocumentBlockControls
        state={block()}
        editor={editor()}
        host={editor() ? root : undefined}
        editable={props.editable}
      />
      <Show when={props.editable}>
        <AttachmentPicker
          compact
          showButton={false}
          disabled={!props.editable}
          draftId={props.attachmentDraftId}
          scopeKey={props.attachmentScopeKey}
          fieldKey={props.label}
          content={props.value}
          privacy={
            props.attachmentDraftId ? "create" : props.field === "knowledge" ? "autosave" : "save"
          }
          target={() => editor()?.element}
          prepare={() => editor()?.prepareAttachment() ?? (() => {})}
          ref={(handle) => {
            attachments = handle;
          }}
        />
      </Show>
    </div>
  );
}
