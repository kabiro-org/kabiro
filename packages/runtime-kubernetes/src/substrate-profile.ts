import { z } from "zod";

export const nativeArchitecture = z.enum(["amd64", "arm64"]);
export type NativeArchitecture = z.infer<typeof nativeArchitecture>;

/** Select from the observed immutable runtime, never the control-plane host. */
export function nativeRuntimeArchitecture(runtime: {
  version: { attributes: readonly { key: string; value: string }[] };
}): NativeArchitecture {
  const attributes = runtime.version.attributes.filter((item) => item.key === "architecture");
  if (attributes.length !== 1)
    throw Error("Native runtime requires exactly one supported architecture attribute");
  return nativeArchitecture.parse(attributes[0]?.value);
}
