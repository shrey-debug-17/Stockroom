import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import type { Procedures } from "./api-contract";
import { awakeFetch } from "./awake";
import { toast } from "./components/toast";
import { createClient, createRpc, UNREACHABLE } from "./rpc";

type Out<N extends keyof Procedures> = Procedures[N]["output"];
export type Invoice = Out<"invoices.get">;
export type InvoiceLine = Invoice["lines"][number];
export type Batch = Out<"receiving.batch">;
export type Item = Batch["items"][number];
export type ProductStock = Out<"stock.product">;
export type ChallanImport = NonNullable<Out<"challans.list">["lastImport"]>;
export type Challan = Out<"challans.get">;
export type ChallanRow = Out<"challans.list">["challans"][number];
export type TrialRow = Out<"challans.trials">["trials"][number];
export type ChoiceGroup = Out<"challans.toChoose">["groups"][number];
export type Bill = Out<"bills.get">;
export type RegisterImport = import("./api-contract").RegisterImport;

/** The API, with React Query hooks: trpc.invoices.get.useQuery({ id }). The name stayed from the TypeScript server. */
export const trpc = createRpc(awakeFetch);
/** For work that outlives a screen, such as reading photos in the background. */
export const api = createClient("", awakeFetch);

export function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  // A part of the app from before an update, which the server no longer has.
  if (/dynamically imported module|module script/i.test(message)) return "Stockroom was updated. Reload the page and try again.";
  if (!message || /failed to fetch|networkerror|load failed|unexpected token|json/i.test(message)) {
    return UNREACHABLE;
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
    // A failed connection is tried again for about a minute before the screen says it can't reach
    // the server: phones lose their signal for a moment between shelves, and the server may restart.
    queries: {
      networkMode: "always",
      refetchOnWindowFocus: false,
      staleTime: 0,
      retry: (count, error) => count < 6 && !(error as { data?: unknown }).data,
      retryDelay: (attempt) => Math.min(2000 * 2 ** attempt, 15_000),
    },
    mutations: { networkMode: "always", retry: false },
  },
});

const MB = 1024 * 1024;

/** Checked here first: the server refuses a file that is too large, but only after a long upload, and the reason can get lost. */
export function refuseLarge(file: Blob, megabytes: number): void {
  if (file.size > megabytes * MB) throw new Error(`That file is ${Math.ceil(file.size / MB)} MB. The most is ${megabytes} MB, so use a smaller one.`);
}

export async function uploadFile(file: Blob & { name?: string }, kind?: "photo"): Promise<string> {
  refuseLarge(file, 25);
  const response = await awakeFetch(kind ? `/api/files?for=${kind}` : "/api/files", {
    method: "POST",
    body: file,
    headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name ?? "upload") },
  });
  const body = (await response.json().catch(() => {
    throw new Error(UNREACHABLE);
  })) as { id: string; message?: string };
  if (!response.ok) throw new Error(body.message ?? "The upload didn't finish. Try again.");
  return body.id;
}

export async function fetchFile(id: string): Promise<Blob> {
  const response = await awakeFetch(`/api/files/${id}`);
  if (!response.ok) throw new Error("This file couldn't be opened. Reload and try again.");
  return response.blob();
}

/** Uploads one of the company's own bills: to close a trial, or without one to be dispatched on its own. */
export async function uploadBill(file: File, trial?: string): Promise<{ id: string; existing: boolean }> {
  refuseLarge(file, 25);
  const response = await awakeFetch(trial ? `/api/bills?trial=${trial}` : "/api/bills", {
    method: "POST",
    body: file,
    headers: { "content-type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
  });
  const body = (await response.json().catch(() => {
    throw new Error(UNREACHABLE);
  })) as { id: string; existing: boolean; message?: string };
  if (!response.ok) throw new Error(body.message ?? "The bill wasn't uploaded. Try again.");
  return body;
}

/**
 * Call after any change. Screens in view reload; cached copies of other screens are dropped,
 * so an old status or quantity never shows, even for a moment.
 */
export async function refreshAll(): Promise<void> {
  await Promise.all(
    [["invoices"], ["receiving"], ["suppliers"], ["reports"], ["stock"], ["challans"], ["dispatch"], ["bills"]].map((scope) => {
      queryClient.removeQueries({ queryKey: [scope], type: "inactive" });
      return queryClient.invalidateQueries({ queryKey: [scope] });
    }),
  );
}

/** What waits for somebody on the dispatch pages, for the numbers in the menu. Without them the menu still works. */
export const useWaiting = () => trpc.challans.waiting.useQuery(undefined, { staleTime: 60_000, retry: false });
