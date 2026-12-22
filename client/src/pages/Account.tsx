import { Copy, Database, Download, History, KeyRound, Mail } from "lucide-react";
import { Link } from "wouter";
import type { Procedures } from "../api-contract";
import { useState } from "react";
import gmailScript from "../../../scripts/gmail-to-stockroom.gs?raw";
import { messageOf, queryClient, trpc } from "../api";
import { toast } from "../components/toast";
import { ConfirmButton, Field, Loading, LoadError, when } from "../components/ui";

export function AccountPage() {
  const account = trpc.auth.account.useQuery();
  const logout = trpc.auth.logout.useMutation({
    onSuccess: () => {
      // A full reload, so nothing from this account stays in memory on a shared device.
      queryClient.clear();
      window.location.assign("/");
    },
  });
  const replace = trpc.auth.replaceInviteCode.useMutation({ onSuccess: () => void account.refetch() });

  if (account.isPending) return <Loading what="team" />;
  if (account.isError) return <LoadError title="Team" error={account.error} retry={() => void account.refetch()} />;
  const { name, email, teamName, inviteCode, inviteExpires, members } = account.data;
  const expired = inviteExpires !== null && Date.parse(inviteExpires) < Date.now();
  return (
    <>
      <div className="page-head">
        <h1>{teamName}</h1>
      </div>
      <p className="lead">Everyone here sees the same invoices and deliveries.</p>
      {account.data.role === "owner" ? (
        <Members members={members} refresh={() => void account.refetch()} />
      ) : (
        <ul className="people">
          {members.map((m) => (
            <li key={m.id}>
              {m.name}
              {m.role === "owner" && <span className="tag">Owner</span>}
            </li>
          ))}
        </ul>
      )}
      {inviteCode && (
        <section className="block">
          <h2>Invite a teammate</h2>
          {expired ? (
            <>
              <p>The last invite code has expired. Make a new one when somebody joins. Each works for a week.</p>
              <button type="button" className="button button-main" disabled={replace.isPending} onClick={() => replace.mutate()}>
                Make an invite code
              </button>
            </>
          ) : (
            <>
              <p>Ask them to create an account with this code. Anyone who has it can join, so share it only with your team.</p>
              <p className="invite code">{inviteCode}</p>
              {inviteExpires && <p className="quiet">Works until {when(inviteExpires)}. It also changes when you block or remove somebody.</p>}
              <ConfirmButton label="Replace this code" question="Make a new code? The current one stops working." confirmLabel="Replace code" onConfirm={() => replace.mutate()} />
            </>
          )}
        </section>
      )}
      {account.data.role === "owner" && <EmailInvoices intake={account.data.emailIntake} refresh={() => void account.refetch()} />}
      {account.data.role === "owner" && <TrainingData />}
      {account.data.role === "owner" && <Records />}
      <section className="block">
        <h2>Your account</h2>
        <p>
          {name}, {email}
        </p>
        <ChangePassword email={email} />
        <button type="button" className="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
          Sign out
        </button>
      </section>
    </>
  );
}

function ChangePassword({ email }: { email: string }) {
  const [form, setForm] = useState({ current: "", password: "" });
  const [open, setOpen] = useState(false);
  const change = trpc.auth.changePassword.useMutation({
    meta: { inline: true },
    onSuccess: () => {
      setForm({ current: "", password: "" });
      setOpen(false);
      toast("Password changed. Your other devices were signed out.");
    },
  });
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Change password</summary>
      <form
        className="narrow-form"
        onSubmit={(e) => {
          e.preventDefault();
          change.mutate(form);
        }}
      >
        {/* So that a password manager saves the new password for the right account. */}
        <input type="email" value={email} autoComplete="username" readOnly hidden />
        <Field label="Current password" type="password" value={form.current} onChange={(current) => setForm({ ...form, current })} autoComplete="current-password" required />
        <Field
          label="New password"
          type="password"
          value={form.password}
          onChange={(password) => setForm({ ...form, password })}
          autoComplete="new-password"
          hint={{ kind: "note", text: "At least 10 characters. Not your name or phone number." }}
          required
        />
        {change.error && (
          <p className="form-error" role="alert">
            {messageOf(change.error)}
          </p>
        )}
        <button type="submit" className="button button-main" disabled={change.isPending}>
          {change.isPending ? "Saving…" : "Change password"}
        </button>
      </form>
    </details>
  );
}

const megabytes = (n: number) => Math.round(n / 1024 / 1024).toLocaleString("en-IN");

/** For the owner: how full the free database is, and a copy of the records to keep. */
function Records() {
  const storage = trpc.team.storage.useQuery();
  const s = storage.data;
  const share = s ? Math.min(1, s.used / s.limit) : 0;
  return (
    <section className="block">
      <h2>
        <Database aria-hidden /> Storage and backup
      </h2>
      {s && (
        <div className="storage">
          <p>
            {megabytes(s.used)} of {megabytes(s.limit)} MB used, with {s.photos.toLocaleString("en-IN")} {s.photos === 1 ? "photo or document" : "photos and documents"} stored.
          </p>
          <span className="meter" role="img" aria-label={`${Math.round(share * 100)}% of the storage is used`}>
            <span className="meter-fill" style={{ "--share": share } as React.CSSProperties} data-excess={share > 0.8 || undefined} />
          </span>
          {share > 0.8 && <p className="warn">Almost full. Once it is, nothing more can be saved. Move to a larger database plan soon.</p>}
        </div>
      )}
      <p>The free database keeps no copies of itself. Download a backup every week and keep it somewhere safe. It has every record, but not photos, documents or passwords.</p>
      <a className="button" href="/api/backup.zip" download>
        <Download aria-hidden /> Download a backup
      </a>
    </section>
  );
}

type Member = Procedures["auth.account"]["output"]["members"][number];

/** For the owner: everyone in the team, when they last signed in, and blocking or removing them. */
function Members({ members, refresh }: { members: Member[]; refresh: () => void }) {
  const [code, setCode] = useState<{ member: Member; code: string } | null>(null);
  const said = (text: string) => () => {
    toast(text);
    refresh();
  };
  const block = trpc.team.block.useMutation({
    onSuccess: (_, { blocked }) => said(blocked ? "Blocked. The invite code was changed too." : "Unblocked")(),
  });
  const remove = trpc.team.remove.useMutation({ onSuccess: said("Removed. The invite code was changed too.") });
  const reset = trpc.team.resetCode.useMutation({ onSuccess: (made, { userId }) => setCode({ member: members.find((m) => m.id === userId)!, code: made }) });
  return (
    <section className="block">
      <div className="block-head">
        <h2>Members</h2>
        <Link href="/team/activity" className="link">
          <History aria-hidden /> Activity and sign-ins
        </Link>
      </div>
      <ul className="rows members">
        {members.map((m) => (
          <li key={m.id} className="row member">
            <span className="row-main">
              <strong>
                {m.name}
                {m.you && " (you)"}
              </strong>
              <span>{m.email}</span>
              <span className="quiet">
                Joined {m.joined ? when(m.joined) : "—"} · {m.lastSignIn ? `last signed in ${when(m.lastSignIn)}` : "hasn't signed in since joining"}
              </span>
            </span>
            {m.role === "owner" ? (
              <span className="tag">Owner</span>
            ) : (
              <span className="member-actions">
                {m.blocked && <span className="tag tag-bad">Blocked</span>}
                <button type="button" className="button" disabled={block.isPending} onClick={() => block.mutate({ userId: m.id, blocked: !m.blocked })}>
                  {m.blocked ? "Unblock" : "Block"}
                </button>
                {!m.blocked && (
                  <button type="button" className="link" disabled={reset.isPending} onClick={() => reset.mutate({ userId: m.id })}>
                    <KeyRound aria-hidden /> Reset password
                  </button>
                )}
                <ConfirmButton
                  label="Remove"
                  question={`Remove ${m.name} from the team? Their account is deleted. What they did stays in the records.`}
                  confirmLabel="Remove"
                  onConfirm={() => remove.mutate({ userId: m.id })}
                />
              </span>
            )}
          </li>
        ))}
      </ul>
      {code && (
        <div className="key-box" role="status">
          <p>
            <strong>Reset code for {code.member.name}.</strong> Give it to them yourself. On the sign-in page they tap Forgot your password?, then type it with their email and a new password. It works once, for 24 hours, and is shown only now.
          </p>
          <p className="key code">{code.code}</p>
          <div className="actions">
            <button type="button" className="button" onClick={() => void copy(code.code, "Code copied")}>
              <Copy aria-hidden /> Copy code
            </button>
            <button type="button" className="link" onClick={() => setCode(null)}>
              Done
            </button>
          </div>
        </div>
      )}
      <p className="quiet">Blocking signs them out of every device straight away. Unblock to let them back in.</p>
    </section>
  );
}

const copy = (text: string, done: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast(done),
    () => toast("Couldn't copy. Select the text and copy it instead.", "error"),
  );

/**
 * Invoice PDFs that arrive in a Gmail account come in by themselves. A script in that Gmail
 * account sends them here with the team's email key, so Stockroom never holds a Gmail password.
 */
interface Intake {
  createdAt: string;
  lastAt: string | null;
  lastFrom: string;
}

function EmailInvoices({ intake, refresh }: { intake: Intake | null; refresh: () => void }) {
  const [key, setKey] = useState("");
  const make = trpc.auth.createEmailKey.useMutation({
    onSuccess: (k) => {
      setKey(k);
      refresh();
    },
  });
  const off = trpc.auth.turnOffEmail.useMutation({
    onSuccess: () => {
      setKey("");
      toast("Invoices from email turned off");
      refresh();
    },
  });
  const script = gmailScript.replace("{{STOCKROOM_URL}}", window.location.origin);

  return (
    <section className="block mail-intake">
      <h2>
        <Mail aria-hidden /> Invoices from email
      </h2>
      {!intake ? (
        <>
          <p>Invoice PDFs that arrive in your Gmail can appear here by themselves, ready to check. It takes about 5 minutes to set up, and Stockroom never sees your Gmail password.</p>
          <button type="button" className="button button-main" onClick={() => make.mutate()} disabled={make.isPending}>
            Set up invoices from email
          </button>
        </>
      ) : (
        <>
          <p>
            <span className="tag lamp-run">On</span>{" "}
            {intake.lastAt ? `Last invoice arrived ${when(intake.lastAt)}${intake.lastFrom ? ` from ${intake.lastFrom}` : ""}.` : "No invoice has arrived yet."}
          </p>
        </>
      )}

      {key && (
        <div className="key-box" role="status">
          <p>
            <strong>Your email key.</strong> It is shown only now. Anyone with it can add invoices to your team, so keep it in the script only.
          </p>
          <p className="key code">{key}</p>
          <button type="button" className="button" onClick={() => copy(key, "Key copied")}>
            <Copy aria-hidden /> Copy key
          </button>
        </div>
      )}

      {intake && (
        <>
          <ol className="steps">
            <li>
              Signed in to the Gmail account that gets the invoices, open <a href="https://script.google.com/home/projects/create" target="_blank" rel="noopener noreferrer">a new Apps Script project</a>.
            </li>
            <li>
              Delete what's there and paste the script.{" "}
              <button type="button" className="link" onClick={() => copy(script, "Script copied")}>
                <Copy aria-hidden /> Copy the script
              </button>
            </li>
            <li>
              Open Project Settings (the gear icon). Under Script Properties, click Add script property, type <span className="code">STOCKROOM_KEY</span> as the
              Property, paste your email key (it starts with <span className="code">sr_mail_</span>) as the Value, and click Save script properties.
            </li>
            <li>
              Choose <span className="code">setUp</span> at the top, click Run and allow access. New invoice PDFs then arrive every 10 minutes.
            </li>
          </ol>
          <div className="actions">
            <ConfirmButton
              label="Make a new key"
              question="Make a new key? The script stops working until you put the new key in it."
              confirmLabel="Make new key"
              onConfirm={() => make.mutate()}
            />
            <ConfirmButton label="Turn off" question="Turn off invoices from email? The script's key stops working." confirmLabel="Turn off" onConfirm={() => off.mutate()} />
          </div>
        </>
      )}
    </section>
  );
}


/** Photos with hand-corrected box counts, downloadable to train a box-detection model. */
function TrainingData() {
  const stats = trpc.reports.training.useQuery();
  if (!stats.data) return null;
  const { marked, stored, keptForTraining } = stats.data;
  return (
    <section className="block">
      <h2>Box-count training data</h2>
      <p>
        {marked === 0
          ? "No box count has been corrected by hand yet. Each time someone uses Fix the box count, that photo and its marked boxes become training data."
          : `${marked} ${marked === 1 ? "photo has" : "photos have"} a box count corrected by hand; ${stored} ${stored === 1 ? "is" : "are"} still stored.`}{" "}
        {keptForTraining ? "Corrected photos are kept, not deleted after 72 hours." : "Corrected photos are deleted 72 hours after upload, like all counted photos."}
      </p>
      {stored > 0 && (
        <a className="button" href="/api/training/boxes.zip" download>
          <Download aria-hidden /> Download training data (zip)
        </a>
      )}
    </section>
  );
}
