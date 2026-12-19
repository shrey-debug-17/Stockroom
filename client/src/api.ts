import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { createTRPCReact } from "@trpc/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import type { AppRouter } from "../../server/router";
import { toast } from "./components/toast";

type Outputs = inferRouterOutputs<AppRouter>;
export type Invoice = Outputs["invoices"]["get"];
export type InvoiceLine = Invoice["lines"][number];
export type Batch = Outputs["receiving"]["batch"];
export type Item = Batch["items"][number];
export type ProductStock = Outputs["stock"]["product"];
export type ChallanImport = NonNullable<Outputs["challans"]["list"]["lastImport"]>;

export const trpc = createTRPCReact<AppRouter>();

const links = [httpBatchLink({ url: "/api/trpc" })];
export const trpcClient = trpc.createClient({ links });
/** For work that outlives a screen, such as reading photos in the background. */
export const api = createTRPCClient<AppRouter>({ links });

export function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (!message || /failed to fetch|networkerror|load failed|unexpected token|json/i.test(message)) {
    return "Can't reach the server. Check your connection and try again.";
  }
  return message;
}

const signedOut = (error: unknown) => (error as { data?: { code?: string } } | null)?.data?.code === "UNAUTHORIZED";

export const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error) => {
      if (signedOut(error)) void queryClient.invalidateQueries({ queryKey: [["auth", "me"]] });
    },
  }),
  mutationCache: new MutationCache({
    // Forms show their own errors beside the fields and opt out with `meta: { inline: true }`.
    onError: (error, _variables, _result, mutation) => {
      if (!mutation.meta?.inline) toast(messageOf(error), "error");
    },
  }),
  defaultOptions: {
    // Screens hold typed edits, so data only refreshes when a screen opens or something changes.
    // "always" reports a dropped connection straight away instead of silently waiting for it to return.
    queries: { networkMode: "always", refetchOnWindowFocus: false, staleTime: 0, retry: (count, error) => count < 2 && !(error as { data?: unknown }).data },
    mutations: { networkMode: "always", retry: false },
  },
});

export async function uploadFile(file: Blob & { name?: string }): Promise<string> {
  const response = await fetch("/api/files", {
    method: "POST",
    body: file,
    headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name ?? "upload") },
  });
  const body = (await response.json()) as { id: string; message?: string };
  if (!response.ok) throw new Error(body.message ?? "The upload didn't finish. Try again.");
  return body.id;
}

export async function fetchFile(id: string): Promise<Blob> {
  const response = await fetch(`/api/files/${id}`);
  if (!response.ok) throw new Error("This file couldn't be opened. Reload and try again.");
  return response.blob();
}

/**
 * Call after any change. Screens in view reload; cached copies of other screens are dropped,
 * so an old status or quantity never shows, even for a moment.
 */
export async function refreshAll(): Promise<void> {
  await Promise.all(
    [["invoices"], ["receiving"], ["suppliers"], ["reports"]].map((scope) => {
      queryClient.removeQueries({ queryKey: [scope], type: "inactive" });
      return queryClient.invalidateQueries({ queryKey: [scope] });
    }),
  );
}
