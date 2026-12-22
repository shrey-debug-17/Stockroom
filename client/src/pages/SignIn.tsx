import { useState } from "react";
import { messageOf, queryClient, trpc } from "../api";
import { Field } from "../components/ui";

type Mode = "signin" | "join" | "reset";
const TITLE: Record<Mode, string> = { signin: "Sign in", join: "Create an account", reset: "Set a new password" };
const SUBMIT: Record<Mode, string> = { signin: "Sign in", join: "Create account", reset: "Save and sign in" };

export function SignInPage() {
  const [mode, setMode] = useState<Mode>("signin");
  const [form, setForm] = useState({ name: "", email: "", password: "", teamName: "", inviteCode: "", signupCode: "", resetCode: "" });
  const set = (key: keyof typeof form) => (value: string) => setForm((f) => ({ ...f, [key]: value }));
  const signup = trpc.auth.signup.useQuery();
  const options = { onSuccess: () => queryClient.resetQueries(), meta: { inline: true } };
  const login = trpc.auth.login.useMutation(options);
  const register = trpc.auth.register.useMutation(options);
  const reset = trpc.auth.resetPassword.useMutation(options);
  const active = { signin: login, join: register, reset }[mode];
  const joining = mode === "join";
  const go = (to: Mode) => () => {
    setMode(to);
    // A password typed for one form isn't meant for another.
    setForm((f) => ({ ...f, password: "" }));
  };

  return (
    <main className="door">
      <div className="door-sign">
        <h1>Stockroom</h1>
        <p>Check what arrived against what was ordered.</p>
      </div>
      <form
        className="door-form"
        onSubmit={(e) => {
          e.preventDefault();
          const { resetCode, ...rest } = form;
          if (mode === "join") register.mutate(rest);
          else if (mode === "reset") reset.mutate({ email: form.email, code: resetCode, password: form.password });
          else login.mutate({ email: form.email, password: form.password });
        }}
      >
        <h2>{TITLE[mode]}</h2>
        {mode === "reset" && <p className="quiet">Ask your team owner for a reset code. They make one on the Team page, beside your name.</p>}
        {joining && <Field label="Your name" value={form.name} onChange={set("name")} autoComplete="name" required />}
        <Field label="Email" type="email" value={form.email} onChange={set("email")} autoComplete="email" required />
        {mode === "reset" && <Field label="Reset code" code value={form.resetCode} onChange={set("resetCode")} autoComplete="one-time-code" required />}
        <Field
          label={mode === "reset" ? "New password" : "Password"}
          type="password"
          value={form.password}
          onChange={set("password")}
          autoComplete={mode === "signin" ? "current-password" : "new-password"}
          hint={mode === "signin" ? null : { kind: "note", text: "At least 10 characters. Not your name or phone number." }}
          required
        />
        {joining && (
          <>
            <Field
              label="Invite code"
              code
              value={form.inviteCode}
              onChange={set("inviteCode")}
              hint={{ kind: "note", text: "Only if a teammate gave you one. Leave it empty to start a new team." }}
            />
            {!form.inviteCode && (
              <>
                <Field label="Team name" value={form.teamName} onChange={set("teamName")} autoComplete="organization" />
                {signup.data?.needsCode && (
                  <Field
                    label="Setup code"
                    value={form.signupCode}
                    onChange={set("signupCode")}
                    hint={{ kind: "note", text: "Needed to start a new team. It was chosen by whoever set up this Stockroom." }}
                    required
                  />
                )}
              </>
            )}
          </>
        )}
        {active.error && (
          <p className="form-error" role="alert">
            {messageOf(active.error)}
          </p>
        )}
        <button type="submit" className="button button-main button-wide" disabled={active.isPending}>
          {active.isPending ? "One moment…" : SUBMIT[mode]}
        </button>
        <div className="door-links">
          {mode === "signin" ? (
            <>
              <button type="button" className="link" onClick={go("join")}>
                Create an account
              </button>
              <button type="button" className="link" onClick={go("reset")}>
                Forgot your password?
              </button>
            </>
          ) : (
            <button type="button" className="link" onClick={go("signin")}>
              {joining ? "I already have an account" : "Back to sign in"}
            </button>
          )}
        </div>
      </form>
    </main>
  );
}
