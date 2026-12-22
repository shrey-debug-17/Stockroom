import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awakeFetch } from "../../client/src/awake";

/** What Render answers for a server that's asleep, as seen on the live site. */
const turnedAway = () => new Response("<!DOCTYPE html><title>502</title>", { status: 502, headers: { "content-type": "text/html", "x-render-routing": "no-deploy" } });
const fine = (body: unknown = { data: 1 }) => new Response(JSON.stringify(body), { status: 200 });

let calls: string[];
let awake: boolean;
let answer: (url: string) => Response;

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  awake = false;
  answer = () => (awake ? fine() : turnedAway());
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    return answer(url);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a sleeping server", () => {
  it("is waited for, and then the request is sent once more", async () => {
    const sent = awakeFetch("/api/files", { method: "POST", body: "photo" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((c) => c === "/api/files")).toHaveLength(1);
    awake = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await sent).status).toBe(200);
    expect(calls.filter((c) => c === "/api/files")).toHaveLength(2);
  });

  it("is asked about once, however many requests are waiting", async () => {
    const sent = Promise.all(["/a", "/b", "/c"].map((url) => awakeFetch(url)));
    await vi.advanceTimersByTimeAsync(9_100);
    expect(calls.filter((c) => c === "/api/health")).toHaveLength(3);
    awake = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await sent).map((r) => r.status)).toEqual([200, 200, 200]);
  });

  it("that doesn't wake within two minutes ends in the error, not in waiting for ever", async () => {
    const sent = awakeFetch("/a");
    await vi.advanceTimersByTimeAsync(130_000);
    expect((await sent).status).toBe(502);
    // The next tap starts a new wait.
    awake = true;
    expect((await awakeFetch("/a")).status).toBe(200);
  });

  it("is waited for until its database answers too", async () => {
    let healthy = false;
    answer = (url) => (url === "/api/health" ? new Response("{}", { status: healthy ? 200 : 503 }) : healthy ? fine() : turnedAway());
    const sent = awakeFetch("/a");
    await vi.advanceTimersByTimeAsync(7_000);
    healthy = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await sent).status).toBe(200);
  });
});

describe("a request the server may already have acted on", () => {
  it.each([
    ["the server's own error", () => new Response("{}", { status: 500 })],
    ["a connection cut while it worked", () => new Response("", { status: 502 })],
    ["a full database", () => new Response("{}", { status: 503 })],
  ])("is never sent again by itself: %s", async (_, response) => {
    answer = response;
    expect((await awakeFetch("/api/rpc/dispatch.confirm", { method: "POST" })).status).toBeGreaterThanOrEqual(500);
    expect(calls).toEqual(["/api/rpc/dispatch.confirm"]);
  });

  it("nor is one that lost its connection", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      throw new TypeError("Failed to fetch");
    });
    await expect(awakeFetch("/api/rpc/receiving.confirm", { method: "POST" })).rejects.toThrow("Failed to fetch");
    expect(calls).toHaveLength(1);
  });
});
