import type { ModelProvider } from "#domain/models";
import { asRecord } from "#domain/schema-primitives";

export { asRecord };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return asRecord(value) !== null;
}

export type ResolvedModelConnection = {
  provider?: ModelProvider;
  baseURL?: string;
  apiKey: string;
};
