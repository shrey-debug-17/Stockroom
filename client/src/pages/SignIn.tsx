import { useState } from "react";
import { messageOf, queryClient, trpc } from "../api";
import { Field } from "../components/ui";

export function SignInPage() {
  const [joining, setJoining] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", password: "", teamName: "", inviteCode: "", signupCode: "" });
  const set = (key: keyof typeof form) => (value: string) => setForm((f) => ({ ...f, [key]: value }));
  const signup = trpc.auth.signup.useQuery();
  const options = { onSuccess: () => queryClient.resetQueries(), meta: { inline: true } };
  const login = trpc.auth.login.useMutation(options);
  const register = trpc.auth.register.useMutation(options);
  const active = joining ? register : login;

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
          if (joining) register.mutate(form);
          else login.mutate({ email: form.email, password: form.password });
        }}
      >
        <h2>{joining ? "Create an account" : "Sign in"}</h2>
        {joining && <Field label="Your name" value={form.name} onChange={set("name")} autoComplete="name" required />}
        <Field label="Email" type="email" value={form.email} onChange={set("email")} autoComplete="email" required />
        <Field
          label="Password"
          type="password"
          value={form.password}
          onChange={set("password")}
          autoComplete={joining ? "new-password" : "current-password"}
          hint={joining ? { kind: "note", text: "At least 10 characters" } : null}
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
          {joining ? "Create account" : "Sign in"}
        </button>
        <button type="button" className="link" onClick={() => setJoining(!joining)}>
          {joining ? "I already have an account" : "Create an account"}
        </button>
      </form>
    </main>
  );
}
