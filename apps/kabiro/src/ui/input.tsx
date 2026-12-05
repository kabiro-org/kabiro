import { Input as PrimitiveInput, InputClear, InputGroup } from "@ui-sdk/solid/input";
import { Textarea as PrimitiveTextarea } from "@ui-sdk/solid/textarea";
import type { ComponentProps } from "solid-js";

export { InputClear, InputGroup };

export function Input(props: ComponentProps<typeof PrimitiveInput>) {
  return <PrimitiveInput {...props} />;
}

export function Textarea(props: ComponentProps<typeof PrimitiveTextarea>) {
  return <PrimitiveTextarea {...props} />;
}
