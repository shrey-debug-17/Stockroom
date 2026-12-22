import { useSyncExternalStore } from "react";

interface Toast {
  id: number;
  text: string;
  kind: "done" | "error";
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const set = (next: Toast[]) => {
  toasts = next;
  listeners.forEach((l) => l());
};
const dismiss = (id: number) => set(toasts.filter((t) => t.id !== id));

export function toast(text: string, kind: Toast["kind"] = "done"): void {
  const id = nextId++;
  set([...toasts.filter((t) => t.text !== text).slice(-2), { id, text, kind }]);
  setTimeout(() => dismiss(id), kind === "error" ? 9000 : 3500);
}

/** A notice that stays until the function it returns is called. */
export function notice(text: string): () => void {
  const id = nextId++;
  set([...toasts.filter((t) => t.text !== text).slice(-2), { id, text, kind: "done" }]);
  return () => dismiss(id);
}

export function Toasts() {
  const shown = useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => toasts,
  );
  return (
    <div className="toasts" aria-live="polite">
      {shown.map((t) => (
        <button key={t.id} type="button" className={`toast toast-${t.kind}`} role={t.kind === "error" ? "alert" : undefined} onClick={() => dismiss(t.id)}>
          {t.text}
        </button>
      ))}
    </div>
  );
}
