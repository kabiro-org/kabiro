import { z } from "zod";

export const optionalString = z.preprocess(
  (value) => (value === null ? undefined : value instanceof Date ? value.toISOString() : value),
  z.string().optional(),
);

export function optionalEnum<const TValues extends readonly [string, ...string[]]>(
  values: TValues,
) {
  return z.preprocess((value) => (value === null ? undefined : value), z.enum(values).optional());
}
