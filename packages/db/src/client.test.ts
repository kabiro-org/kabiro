import { expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { type createDatabase, isUniqueViolation, runSerializableTransaction } from "./client";

const cyclicError: Record<string, unknown> = { code: "23503" };
cyclicError["cause"] = cyclicError;

test.each([
  { label: "direct postgres 23505", cause: { code: "23505" }, expected: true },
  {
    label: "DrizzleQueryError wrapping 23505",
    cause: new DrizzleQueryError(
      "insert into t",
      [],
      Object.assign(new Error("dup"), { code: "23505" }),
    ),
    expected: true,
  },
  {
    label: "nested Error cause wrapping 23505",
    cause: new Error("outer", { cause: new Error("mid", { cause: { code: "23505" } }) }),
    expected: true,
  },
  { label: "other postgres error code", cause: { code: "23503" }, expected: false },
  { label: "plain Error", cause: new Error("boom"), expected: false },
  { label: "null", cause: null, expected: false },
  { label: "undefined", cause: undefined, expected: false },
  { label: "string primitive", cause: "23505", expected: false },
  { label: "cyclic cause chain", cause: cyclicError, expected: false },
])("isUniqueViolation handles $label", ({ cause, expected }) => {
  expect(isUniqueViolation(cause)).toBe(expected);
});

test.each([
  { code: "40001", failures: 0, wrapped: false, attempts: 1, succeeds: true },
  { code: "40001", failures: 4, wrapped: false, attempts: 5, succeeds: true },
  { code: "40001", failures: 4, wrapped: true, attempts: 5, succeeds: true },
  { code: "40001", failures: 5, wrapped: true, attempts: 5, succeeds: false },
  { code: "23505", failures: 1, wrapped: true, attempts: 1, succeeds: false },
])("serializable retry: $code / $failures / wrapped=$wrapped", async (input) => {
  let attempts = 0;
  const failure = Object.assign(new Error("database conflict"), { code: input.code });
  const cause = input.wrapped ? new DrizzleQueryError("update t", [], failure) : failure;
  const db = {
    async transaction(_fn: unknown, options: unknown) {
      expect(options).toEqual({ isolationLevel: "serializable" });
      if (++attempts <= input.failures) throw cause;
      return "committed";
    },
  } as unknown as ReturnType<typeof createDatabase>["db"];
  const result = runSerializableTransaction(db, async () => "committed");
  if (input.succeeds) expect(await result).toBe("committed");
  else await expect(result).rejects.toBe(cause);
  expect(attempts).toBe(input.attempts);
});
