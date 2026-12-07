import { Input as PrimitiveInput } from "@ui-sdk/solid/input";
import { Textarea as PrimitiveTextarea } from "@ui-sdk/solid/textarea";
import type { ComponentProps } from "solid-js";

export function Input(props: ComponentProps<typeof PrimitiveInput>) {
  return <PrimitiveInput {...props} />;
}

export function Textarea(props: ComponentProps<typeof PrimitiveTextarea>) {
  return <PrimitiveTextarea {...props} />;
}
