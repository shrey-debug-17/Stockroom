import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "wouter";
import type { Balance } from "../rules/lines";
import { messageOf } from "../api";
import type { Reading } from "../readings";

export const show = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 3 });

/** "1 unit", "2 units", "1 box". Units such as m and kg stay as they are. */
export function amount(n: number, unit: string): string {
  const one = unit === "boxes" ? "box" : /^(?:unit|set|pair|packet|roll|coil)s$/.test(unit) ? unit.slice(0, -1) : unit;
  return `${show(n)} ${n === 1 ? one : unit}`;
}

export function parseNumber(text: string): number | null {
  const clean = text.replace(/,/g, "").trim();
  if (!/^\d+(\.\d+)?$/.test(clean)) return null;
  return Number(clean);
}

interface FieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** "check" marks a machine reading nobody has changed yet. */
  hint?: { kind: "check" | "missing" | "note"; text: string } | null | undefined;
  type?: "text" | "date" | "email" | "password";
  minLength?: number;
  number?: boolean;
  code?: boolean;
  disabled?: boolean;
  required?: boolean;
  autoComplete?: string;
}

export function Field({ label, value, onChange, hint, type = "text", number, code, disabled, required, minLength, autoComplete = "off" }: FieldProps) {
  const id = useId();
  return (
    <div className={`field ${hint ? `field-${hint.kind}` : ""}`}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode={number ? "decimal" : undefined}
        className={code ? "code" : number ? "number" : undefined}
        autoCapitalize={code ? "characters" : undefined}
        spellCheck={false}
        autoComplete={autoComplete}
        aria-describedby={hint ? `${id}-hint` : undefined}
        disabled={disabled}
        required={required}
        minLength={minLength}
      />
      {hint && (
        <p className="hint" id={`${id}-hint`}>
          {hint.text}
        </p>
      )}
    </div>
  );
}

/**
 * The load bar: what was ordered fills up to a marked line, and anything past the line is
 * excess, the way an overfilled pallet sticks out past its floor marking.
 */
export function LoadBar({ balance, unit }: { balance: Balance; unit: string }) {
  const { ordered, received, pending, excess } = balance;
  const span = Math.max(ordered, received, 1);
  const inOrder = Math.min(received, ordered);
  return (
    <div className="load">
      <div className="load-bar" aria-hidden="true">
        <span className="load-ordered" style={{ width: `${(ordered / span) * 100}%` }}>
          <span className="load-received" style={{ width: ordered ? `${(inOrder / ordered) * 100}%` : 0 }} />
        </span>
        {excess > 0 && <span className="load-excess" style={{ width: `${(excess / span) * 100}%` }} />}
      </div>
      <dl className="load-figures">
        <div>
          <dt>Ordered</dt>
          <dd>{show(ordered)}</dd>
        </div>
        <div className={received > 0 ? "is-received" : ""}>
          <dt>Received</dt>
          <dd>{show(received)}</dd>
        </div>
        <div>
          <dt>Pending</dt>
          <dd>{show(pending)}</dd>
        </div>
        <div className={excess > 0 ? "is-excess" : ""}>
          <dt>Excess</dt>
          <dd>{show(excess)}</dd>
        </div>
      </dl>
      <span className="load-unit">{unit}</span>
    </div>
  );
}

export function ReadingStatus({ reading, onSkip, onRetry }: { reading: Reading; onSkip: () => void; onRetry: () => void }) {
  if (reading.state === "failed") {
    return (
      <div className="reading reading-failed" role="alert">
        <p>The text couldn't be read. {reading.message}</p>
        <div className="actions">
          <button type="button" className="button" onClick={onRetry}>
            Try again
          </button>
          <button type="button" className="button" onClick={onSkip}>
            Type it in
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="reading">
      <p role="status">{reading.step}…</p>
      <progress max={1} value={reading.done || undefined} />
      <button type="button" className="link" onClick={onSkip}>
        Skip and type it in
      </button>
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  // The free server sleeps when nobody uses it. Without a word, a minute's wait looks like a fault.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 5000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <p className="quiet" role="status">
      Loading {what}…{slow && " Stockroom was asleep and is starting up. This can take a minute."}
    </p>
  );
}

/**
 * Enter in a form of several fields: the phone keyboard's Go, and every scan of a barcode scanner,
 * press it. It goes to the next field, instead of confirming a form that is only half filled in.
 */
export function nextOnEnter(event: KeyboardEvent<HTMLFormElement>): void {
  const field = event.target;
  if (event.key !== "Enter" || !(field instanceof HTMLInputElement)) return;
  event.preventDefault();
  if (field.type === "radio" || field.type === "checkbox") return field.click();
  const fields = [...event.currentTarget.querySelectorAll<HTMLInputElement>("input:not([type=radio], [type=checkbox], :disabled)")].filter((f) => f.offsetParent !== null);
  const next = fields[fields.indexOf(field) + 1];
  if (next) next.focus();
  else field.blur();
}

/**
 * Something that couldn't be loaded. A page with nothing else to show gives its `title` and a way
 * `back`. A record that doesn't exist gets no "Try again": trying again can't help.
 */
export function LoadError({ error, retry, title, back }: { error: unknown; retry: () => void; title?: string; back?: { href: string; label: string } }) {
  const code = (error as { data?: { code?: string } } | null)?.data?.code;
  return (
    <>
      {title && <h1 className="load-title">{title}</h1>}
      <div className="notice notice-bad" role="alert">
        <p>{messageOf(error)}</p>
        {code !== "NOT_FOUND" && code !== "BAD_REQUEST" && (
          <button type="button" className="button" onClick={retry}>
            Try again
          </button>
        )}
        {back && (
          <Link href={back.href} className="button">
            {back.label}
          </Link>
        )}
      </div>
    </>
  );
}

/** An action that needs a second tap, shown in place instead of a browser pop-up. */
export function ConfirmButton({ label, question, confirmLabel, onConfirm, children }: { label: string; question: string; confirmLabel: string; onConfirm: () => void; children?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className="link" onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  }
  return (
    <div className="ask" role="group" aria-label={question}>
      <p>{question}</p>
      {children}
      <div className="actions">
        <button
          type="button"
          className="button button-bad"
          onClick={() => {
            setAsking(false);
            onConfirm();
          }}
        >
          {confirmLabel}
        </button>
        <button type="button" className="button" onClick={() => setAsking(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Saves unsaved typing when the person moves to another screen, and warns before closing the tab. */
export function useSaveOnLeave(dirty: boolean, save: () => void): void {
  const latest = useRef({ dirty, save });
  latest.current = { dirty, save };
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (latest.current.dirty) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      if (latest.current.dirty) latest.current.save();
    };
  }, []);
}

export function when(isoTime: string): string {
  return new Date(isoTime).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}
