import { type Accessor, createEffect, createMemo } from "solid-js";

export function shallowEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((v, i) => Object.is(v, right[i]));
  if (
    typeof left === "object" &&
    typeof right === "object" &&
    left !== null &&
    right !== null &&
    Object.getPrototypeOf(left) === Object.prototype &&
    Object.getPrototypeOf(right) === Object.prototype
  ) {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]))
    );
  }
  return false;
}

type ChangeEffectCallback<T> =
  | ((value: T, previous: T | undefined) => () => void)
  | ((value: T, previous: T | undefined) => void);

export function createChangeEffect<T>(
  source: Accessor<T>,
  effect: ChangeEffectCallback<T>,
  options?: { defer?: boolean },
): void {
  const memoized = createMemo(source, { equals: shallowEqual });
  let initialized = false;
  let previous: T | undefined;
  createEffect(memoized, (value) => {
    const prev = initialized ? previous : undefined;
    const first = !initialized;
    initialized = true;
    previous = value;
    if (first && options?.defer) return;
    const cleanup = effect(value, prev);
    return typeof cleanup === "function" ? cleanup : undefined;
  });
}
