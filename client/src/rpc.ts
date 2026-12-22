import {
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import type { Procedures } from "./api-contract";

/**
 * A typed client for the Python API. Each call is one HTTP request: GET /api/rpc/<name>?input=…
 * for a query, POST /api/rpc/<name> for a change. Its shape is what the screens already use:
 * rpc.invoices.get.useQuery({ id }), rpc.invoices.save.useMutation(), rpc.invoices.get.query({ id }).
 */

type Name = keyof Procedures;
type Scope = Name extends `${infer S}.${string}` ? S : never;
type In<N extends Name> = Procedures[N]["input"];
type Out<N extends Name> = Procedures[N]["output"];

/** What the server said went wrong. `data.code` is UNAUTHORIZED, CONFLICT, BAD_REQUEST and so on. */
export class RpcError extends Error {
  readonly data: { code: string; httpStatus: number };
  constructor(message: string, code: string, httpStatus: number) {
    super(message);
    this.name = "RpcError";
    this.data = { code, httpStatus };
  }
}

export type QueryOptions<N extends Name> = Omit<UseQueryOptions<Out<N>, RpcError, Out<N>>, "queryKey" | "queryFn">;
export type MutationOptions<N extends Name> = Omit<UseMutationOptions<Out<N>, RpcError, In<N>>, "mutationFn">;

type QueryEndpoint<N extends Name> = {
  useQuery(input: In<N>, options?: QueryOptions<N>): UseQueryResult<Out<N>, RpcError>;
  query(input: In<N>): Promise<Out<N>>;
};
type MutationEndpoint<N extends Name> = {
  useMutation(options?: MutationOptions<N>): UseMutationResult<Out<N>, RpcError, In<N>>;
  mutate(input: In<N>): Promise<Out<N>>;
};
type Endpoint<N extends Name> = Procedures[N]["kind"] extends "query" ? QueryEndpoint<N> : MutationEndpoint<N>;

export type Rpc = {
  [S in Scope]: { [N in Name as N extends `${S}.${infer P}` ? P : never]: Endpoint<N> };
};

type Utils = {
  [S in Scope]: {
    [N in Name as N extends `${S}.${infer P}` ? (Procedures[N]["kind"] extends "query" ? P : never) : never]: {
      prefetch(input: In<N>): Promise<void>;
      invalidate(input?: In<N>): Promise<void>;
    };
  };
};

/** The cache key, laid out as before: [[scope, name], { input, type }], so refreshing a scope still matches. */
export const keyOf = (name: string, input: unknown) => [name.split("."), { input, type: "query" }] as const;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Also when something else answers in the server's place, such as an error page or a Wi-Fi sign-in page. */
export const UNREACHABLE = "Can't reach the server. Check your connection and try again.";

export function createCaller(base = "", fetcher: Fetch = (url, init) => fetch(url, init)) {
  return async function send(name: string, kind: "query" | "mutation", input: unknown): Promise<unknown> {
    const url = `${base}/api/rpc/${name}`;
    let response: Response;
    if (kind === "query") {
      response = await fetcher(input === undefined ? url : `${url}?input=${encodeURIComponent(JSON.stringify(input))}`);
    } else {
      response = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input ?? null) });
    }
    let body: { data?: unknown; error?: { message: string; code: string; httpStatus: number }; message?: string };
    try {
      body = await response.json();
    } catch {
      throw new Error(UNREACHABLE);
    }
    if (body.error) throw new RpcError(body.error.message, body.error.code, body.error.httpStatus);
    if (!response.ok) throw new RpcError(body.message ?? "Something went wrong on the server. Try again.", "INTERNAL_SERVER_ERROR", response.status);
    return body.data ?? null;
  };
}

/** `x.scope.method` → leaf("scope.method"). Properties in `own` are returned as they are. */
function tree<T>(leaf: (name: string) => unknown, own: Record<string, unknown> = {}): T {
  return new Proxy(own, {
    get: (target, scope) => {
      if (typeof scope !== "string" || scope in target) return Reflect.get(target, scope);
      return new Proxy({}, { get: (_, method) => (typeof method === "string" ? leaf(`${scope}.${method}`) : undefined) });
    },
  }) as T;
}

/** Calls without React, for work that outlives a screen and for tests. */
export function createClient(base = "", fetcher?: Fetch): { [S in Scope]: { [N in Name as N extends `${S}.${infer P}` ? P : never]: Procedures[N]["kind"] extends "query" ? Pick<QueryEndpoint<N>, "query"> : Pick<MutationEndpoint<N>, "mutate"> } } {
  const send = createCaller(base, fetcher);
  return tree((name) => ({ query: (input: unknown) => send(name, "query", input), mutate: (input: unknown) => send(name, "mutation", input) }));
}

export function createRpc(fetcher?: Fetch) {
  const send = createCaller("", fetcher);
  function useUtils(): Utils {
    const client = useQueryClient();
    return tree<Utils>((name) => ({
      prefetch: (input: unknown) => client.prefetchQuery({ queryKey: keyOf(name, input), queryFn: () => send(name, "query", input) }),
      invalidate: (input?: unknown) => client.invalidateQueries({ queryKey: input === undefined ? [name.split(".")] : keyOf(name, input) }),
    }));
  }
  function Provider({ queryClient, children }: { queryClient: QueryClient; children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  }
  const endpoints = tree<Rpc & { useUtils: typeof useUtils; Provider: typeof Provider }>((name) => ({
    useQuery: (input: unknown, options: object = {}) =>
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useQuery({ queryKey: keyOf(name, input), queryFn: () => send(name, "query", input), ...options }),
    useMutation: (options: object = {}) =>
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useMutation({ mutationFn: (input: unknown) => send(name, "mutation", input), ...options }),
    query: (input: unknown) => send(name, "query", input),
    mutate: (input: unknown) => send(name, "mutation", input),
  }), { useUtils, Provider });
  return endpoints;
}
