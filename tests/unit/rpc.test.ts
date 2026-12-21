import { describe, expect, it } from "vitest";
import { createClient, createRpc, keyOf, RpcError } from "../../client/src/rpc";

describe("the screens' API client", () => {
  it("keeps its own helpers apart from the API's procedures", () => {
    const rpc = createRpc();
    expect(typeof rpc.Provider).toBe("function");
    expect(typeof rpc.useUtils).toBe("function");
    expect(typeof rpc.invoices.get.useQuery).toBe("function");
  });

  it("asks with GET for reads and POST for changes, and reports the server's message", async () => {
    const seen: string[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? "GET"} ${url} ${init?.body ?? ""}`.trim());
      if (url.includes("invoices.discard")) return new Response(JSON.stringify({ error: { message: "This invoice was changed by someone else.", code: "CONFLICT", httpStatus: 409 } }), { status: 409 });
      return new Response(JSON.stringify({ data: { ok: true } }));
    };
    const api = createClient("http://x", fetcher);
    expect(await api.stock.check.query()).toEqual({ ok: true });
    await api.invoices.get.query({ id: "a b" });
    const error = await api.invoices.discard.mutate({ id: "1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ message: "This invoice was changed by someone else.", data: { code: "CONFLICT", httpStatus: 409 } });
    expect(seen).toEqual([
      "GET http://x/api/rpc/stock.check",
      `GET http://x/api/rpc/invoices.get?input=${encodeURIComponent('{"id":"a b"}')}`,
      'POST http://x/api/rpc/invoices.discard {"id":"1"}',
    ]);
  });

  it("caches by scope and name, so refreshing a scope reaches every screen in it", () => {
    expect(keyOf("invoices.get", { id: "1" })).toEqual([["invoices", "get"], { input: { id: "1" }, type: "query" }]);
  });
});
