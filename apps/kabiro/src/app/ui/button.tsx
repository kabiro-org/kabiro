import { Button as PrimitiveButton } from "@ui-sdk/solid/button";
import type { ComponentProps } from "solid-js";

export type ButtonProps = ComponentProps<typeof PrimitiveButton>;

export function Button(props: ButtonProps) {
  return <PrimitiveButton {...props} />;
}
