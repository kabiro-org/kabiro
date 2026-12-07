import { z } from "zod";

export function isStructuredOutputFailure(cause: unknown) {
  if (cause instanceof z.ZodError) return true;
  const parsed = z.object({ id: z.string() }).safeParse(cause);
  return (
    parsed.success &&
    [
      "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      "STRUCTURED_OUTPUT_OBJECT_UNDEFINED",
      "STRUCTURED_OUTPUT_TRUNCATED",
    ].includes(parsed.data.id)
  );
}
