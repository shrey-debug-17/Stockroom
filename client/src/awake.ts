import { notice } from "./components/toast";

/**
 * On Render's free plan the server sleeps after 15 minutes without use and takes up to a minute to
 * wake. Until then Render answers for it, and says so in this header: the request never reached the
 * server, so sending it again can't do anything twice.
 */
const asleep = (response: Response) => response.status >= 500 && /no-deploy|hibernat/i.test(response.headers.get("x-render-routing") ?? "");

const ASK_EVERY = 3000;
const GIVE_UP_AFTER = 120_000;
let waking: Promise<void> | null = null;

/** Waits until the server answers. Everything sent in the meantime shares one wait and one notice. */
function wake(): Promise<void> {
  waking ??= (async () => {
    const close = notice("The server was asleep and is waking up. This can take a minute. What you did will go through then.");
    try {
      for (const start = Date.now(); Date.now() - start < GIVE_UP_AFTER; ) {
        await new Promise((resolve) => setTimeout(resolve, ASK_EVERY));
        const ready = await fetch("/api/health", { cache: "no-store" }).then((r) => r.ok, () => false);
        if (ready) return;
      }
    } finally {
      close();
      waking = null;
    }
  })();
  return waking;
}

/** `fetch` that waits for a sleeping server instead of failing. */
export async function awakeFetch(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  if (!asleep(response)) return response;
  await wake();
  return fetch(url, init);
}
