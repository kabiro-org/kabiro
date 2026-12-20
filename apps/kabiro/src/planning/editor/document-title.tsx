import { Show } from "solid-js";
import { Textarea } from "../../app/ui/input";

const TITLE_EDIT_CLASS =
  "m-0 block min-h-[var(--control-height)] w-full min-w-0 resize-none overflow-hidden rounded-xs border-0 bg-transparent px-0 py-0.5 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink shadow-none transition-colors focus:bg-transparent focus:shadow-none focus:outline-none focus-visible:outline-none [field-sizing:content] [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";
const TITLE_STATIC_CLASS =
  "m-0 min-w-0 flex-1 p-0 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";

export function DocumentTitle(props: {
  value: string;
  onChange?: ((value: string) => void) | undefined;
  editable?: boolean | undefined;
  label: string;
  placeholder?: string | undefined;
  maxLength?: number | undefined;
  class?: string | undefined;
  onEnter?: (() => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent, element: HTMLElement) => void) | undefined;
  onFocus?: ((element: HTMLElement) => void) | undefined;
  ref?: ((element: HTMLTextAreaElement) => void) | undefined;
}) {
  const isEditable = () => props.editable !== false && Boolean(props.onChange);
  return (
    <Show
      when={isEditable()}
      fallback={
        <h2
          class={[TITLE_STATIC_CLASS, props.class ? ` ${props.class}` : ""]}
          aria-label={props.label}
        >
          {props.value || props.placeholder}
        </h2>
      }
    >
      <Textarea
        ref={props.ref}
        class={`${TITLE_EDIT_CLASS}${props.class ? ` ${props.class}` : ""}`}
        aria-label={props.label}
        placeholder={props.placeholder}
        data-field="title"
        maxlength={props.maxLength ?? 200}
        rows={1}
        value={props.value}
        onFocus={(e) => props.onFocus?.(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            return props.onEnter?.();
          }
          props.onKeyDown?.(e, e.currentTarget);
        }}
        onValueChange={(next) => isEditable() && props.onChange?.(next.replace(/\s*\n+\s*/g, " "))}
      />
    </Show>
  );
}
