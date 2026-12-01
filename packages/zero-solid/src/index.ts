import {
  type BaseDefaultContext,
  type BaseDefaultSchema,
  type ConnectionState,
  type CustomMutatorDefs,
  type DefaultContext,
  type DefaultSchema,
  type ErroredQuery,
  type HumanReadable,
  type MaterializeOptions,
  type PullRow,
  type QueryOrQueryRequest,
  type ReadonlyJSONValue,
  type ResultType,
  Zero,
  type ZeroOptions,
} from "@rocicorp/zero";
import { addContextToQuery, asQueryInternals } from "@rocicorp/zero/bindings";
import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type ParentProps,
  useContext,
} from "solid-js";
import {
  isHiddenTabDisconnect,
  isTransientAPIConnectionError,
  listenToMaterializedView,
  ZeroClientLifecycle,
  zeroStorageKey,
} from "./lifecycle";
import { createQueryData } from "./query-data";
import { createQuerySelection } from "./query-selection";

type AnyZero = Zero<BaseDefaultSchema, CustomMutatorDefs | undefined, BaseDefaultContext>;
type PreloadOptions = Parameters<AnyZero["preload"]>[1];
const ZeroContext = createContext<Accessor<AnyZero | undefined> | null>(null);

export function ZeroProvider<
  S extends BaseDefaultSchema = DefaultSchema,
  MD extends CustomMutatorDefs | undefined = undefined,
  C extends BaseDefaultContext = DefaultContext,
>(
  props: ParentProps<
    Omit<ZeroOptions<S, MD, C>, "batchViewUpdates" | "userID"> & {
      identity: { userId: string; schemaVersion: string; auth?: string } | null;
    }
  >,
) {
  const lifecycle = new ZeroClientLifecycle<Zero<S, MD, C>>();
  const [rotation, setRotation] = createSignal(0);
  const MAX_ROTATIONS = 3;
  const client = createMemo(() => {
    const currentRotation = rotation();
    const contextKey = props.context === undefined ? "" : JSON.stringify(props.context);
    return lifecycle.select(
      props.identity
        ? {
            ...props.identity,
            cacheScope: props.storageKey ?? "factory",
            contextKey,
            ...(currentRotation > 0 ? { rotation: currentRotation } : {}),
          }
        : null,
      (identity) => {
        let rotated = false;
        const rotateOnce = () => {
          if (rotated) return;
          rotated = true;
          setRotation((generation) => (generation < MAX_ROTATIONS ? generation + 1 : generation));
        };
        const handleUpdateNeeded = (reason: { type: string }) => {
          if (
            typeof window !== "undefined" &&
            (reason.type === "VersionNotSupported" || reason.type === "SchemaVersionNotSupported")
          ) {
            const key = `factory:zero-reload:${identity.schemaVersion}`;
            try {
              if (!window.sessionStorage.getItem(key)) {
                window.sessionStorage.setItem(key, "1");
                window.location.reload();
                return;
              }
            } catch {
              // Fall through to bounded in-place rotation when sessionStorage is unavailable.
            }
          }
          rotateOnce();
        };
        return new Zero<S, MD, C>({
          ...Object.fromEntries(
            Object.keys(props)
              .filter((key) => key !== "children" && key !== "identity")
              .map((key) => [key, Reflect.get(props, key)]),
          ),
          cacheURL: props.cacheURL,
          schema: props.schema,
          mutators: props.mutators,
          context: props.context,
          userID: identity.userId,
          auth: identity.auth,
          storageKey: zeroStorageKey(identity),
          batchViewUpdates: (update) => update(),
          // Rotate cleanly in place on stale CVR/replica state (bounded once per client) instead of looping.
          onClientStateNotFound: props.onClientStateNotFound ?? rotateOnce,
          onUpdateNeeded: props.onUpdateNeeded ?? handleUpdateNeeded,
          onStorageFailure:
            props.onStorageFailure ??
            ((failure) => {
              console.warn("Zero local storage unavailable; continuing in memory:", failure.kind);
            }),
        } as ZeroOptions<S, MD, C>);
      },
    );
  });
  if (typeof window !== "undefined") {
    const releaseOnUnload = () => lifecycle.dispose();
    window.addEventListener("pagehide", releaseOnUnload);
    onCleanup(() => {
      window.removeEventListener("pagehide", releaseOnUnload);
      lifecycle.dispose();
    });
  } else {
    onCleanup(() => lifecycle.dispose());
  }
  return ZeroContext({
    value: client as Accessor<AnyZero | undefined>,
    get children() {
      return props.children;
    },
  });
}

export function useZero<
  S extends BaseDefaultSchema = DefaultSchema,
  MD extends CustomMutatorDefs | undefined = undefined,
  C extends BaseDefaultContext = DefaultContext,
>() {
  const client = useContext(ZeroContext);
  if (!client) throw new Error("useZero must be called under ZeroProvider");
  return client as Accessor<Zero<S, MD, C> | undefined>;
}

export function useZeroQuery<
  S extends BaseDefaultSchema,
  TTable extends keyof S["tables"] & string,
  TInput extends ReadonlyJSONValue | undefined,
  TOutput extends ReadonlyJSONValue | undefined,
  TReturn = PullRow<TTable, S>,
  C extends BaseDefaultContext = BaseDefaultContext,
>(
  query: Accessor<QueryOrQueryRequest<TTable, TInput, TOutput, S, TReturn, C> | null>,
  options?: MaterializeOptions,
) {
  const zero = useContext(ZeroContext) as Accessor<Zero<S, undefined, C> | undefined> | null;
  const { data, clear, publish } = createQueryData<HumanReadable<TReturn>>();
  const [completeness, setCompleteness] = createSignal<ResultType>("unknown");
  const [error, setError] = createSignal<ErroredQuery>();
  const [retry, setRetry] = createSignal(0);
  const selected = createQuerySelection(() => {
    const client = zero?.();
    const current = query();
    if (!client || !current) return undefined;
    const resolved = addContextToQuery(current, client.context);
    const internals = asQueryInternals(resolved);
    return {
      client,
      query: resolved,
      key: `${internals.hash()}:${JSON.stringify(internals.format)}`,
    };
  });
  let previous: ReturnType<typeof selected>;
  createEffect(
    () => ({ selected: selected(), retry: retry() }),
    ({ selected: current }) => {
      if (current?.client !== previous?.client || current?.key !== previous?.key) clear();
      previous = current;
      setCompleteness("unknown");
      setError(undefined);
      if (!current) return;
      const primaryKey =
        current.client.schema.tables[asQueryInternals(current.query).ast.table]?.primaryKey;
      if (!primaryKey) throw new Error("Zero query table is missing from the client schema");
      const view = current.client.materialize(current.query, options ?? { ttl: "5m" });
      let populated = false;
      let confirmation: ReturnType<typeof setTimeout> | undefined;
      const dispose = listenToMaterializedView(view, (next) => {
        if (next.completeness === "error" || next.error) {
          clearTimeout(confirmation);
          confirmation = undefined;
          clear();
        } else if (next.data === undefined && next.completeness === "complete" && populated) {
          // A native view's complete flag survives query eviction. Re-materialize
          // after Zero has applied the transaction's got-query invalidation.
          setCompleteness("unknown");
          confirmation ??= setTimeout(() => {
            confirmation = undefined;
            setRetry((value) => value + 1);
          }, 0);
          return;
        } else {
          clearTimeout(confirmation);
          confirmation = undefined;
          populated ||= next.data !== undefined;
          if (next.data !== undefined || next.completeness === "complete")
            publish(next.data, primaryKey);
        }
        setCompleteness(next.completeness);
        setError(next.error);
      });
      return () => {
        clearTimeout(confirmation);
        dispose();
      };
    },
  );
  return { data, completeness, error, retry: () => setRetry((value) => value + 1) };
}

export function useZeroConnection() {
  const zero = useZero();
  const [state, setState] = createSignal<ConnectionState>();
  createEffect(zero, (client) => {
    setState(client?.connection.state.current);
    return client?.connection.state.subscribe(setState);
  });
  return {
    state,
    automaticRecovery: () => isTransientAPIConnectionError(state()),
    hiddenTabDisconnect: () => isHiddenTabDisconnect(state()),
    reconnect: () => zero()?.connection.connect(),
  };
}

export function useZeroPreload<
  S extends BaseDefaultSchema,
  TTable extends keyof S["tables"] & string,
  TInput extends ReadonlyJSONValue | undefined,
  TOutput extends ReadonlyJSONValue | undefined,
  TReturn = PullRow<TTable, S>,
  C extends BaseDefaultContext = BaseDefaultContext,
>(
  query: Accessor<QueryOrQueryRequest<TTable, TInput, TOutput, S, TReturn, C> | null>,
  options?: PreloadOptions,
) {
  const zero = useZero<S, undefined, C>();
  const selected = createQuerySelection(() => {
    const client = zero();
    const current = query();
    if (!client || !current) return undefined;
    const resolved = addContextToQuery(current, client.context);
    const internals = asQueryInternals(resolved);
    return {
      client,
      query: resolved,
      key: `${internals.hash()}:${JSON.stringify(internals.format)}`,
    };
  });
  createEffect(selected, (current) => {
    if (!current) return;
    const preload = current.client.preload(current.query, options);
    void preload.complete.catch(() => {});
    return preload.cleanup;
  });
}

export { listenToMaterializedView, ZeroClientLifecycle };
