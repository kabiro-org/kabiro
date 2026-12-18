import { type Accessor, createEffect, createMemo } from "solid-js";

export function shallowEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!Object.is(left[i], right[i])) return false;
    }
    return true;
  }
  if (
    typeof left === "object" &&
    typeof right === "object" &&
    left !== null &&
    right !== null &&
    Object.getPrototypeOf(left) === Object.prototype &&
    Object.getPrototypeOf(right) === Object.prototype
  ) {
    const leftKeys = Object.keys(left as Record<string, unknown>);
    const rightKeys = Object.keys(right as Record<string, unknown>);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (
        !Object.hasOwn(right as Record<string, unknown>, key) ||
        !Object.is((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

type ChangeEffectCallback<T> =
  | ((value: T, previous: T | undefined) => () => void)
  | ((value: T, previous: T | undefined) => void);

/**
 * Solid 2.0-safe effect that memoizes `source` with shallow tuple/object/primitive equality so
 * `effect` only runs when the derived value actually changes (never on identical re-reads or
 * fresh inline `[a, b]` tuples with equal elements).
 */
export function createChangeEffect<T>(
  source: Accessor<T>,
  effect: ChangeEffectCallback<T>,
  options?: { defer?: boolean },
): void {
  const memoized = createMemo(source, { equals: shallowEqual });
  let initialized = false;
  let previous: T | undefined;
  createEffect(memoized, (value) => {
    if (!initialized) {
      initialized = true;
      previous = value;
      if (options?.defer) return;
      const cleanup = effect(value, undefined);
      return typeof cleanup === "function" ? cleanup : undefined;
    }
    const prev = previous;
    previous = value;
    const cleanup = effect(value, prev);
    return typeof cleanup === "function" ? cleanup : undefined;
  });
}
