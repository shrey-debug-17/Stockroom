import { Copy, Download, Mail, Upload } from "lucide-react";
import { useRef, useState } from "react";
import gmailScript from "../../../scripts/gmail-to-stockroom.gs?raw";
import { messageOf, queryClient, refreshAll, trpc } from "../api";
import { toast } from "../components/toast";
import { ConfirmButton, Loading, LoadError, when } from "../components/ui";

export function AccountPage() {
  const account = trpc.auth.account.useQuery();
  const logout = trpc.auth.logout.useMutation({
    onSuccess: () => {
      // A full reload, so nothing from this account stays in memory on a shared device.
      queryClient.clear();
      window.location.assign("/");
    },
  });
  const replace = trpc.auth.replaceInviteCode.useMutation({ onSuccess: () => account.refetch() });

  if (account.isPending) return <Loading what="team" />;
  if (account.isError) return <LoadError error={account.error} retry={() => void account.refetch()} />;
  const { name, email, teamName, inviteCode, members } = account.data;
  return (
    <>
      <div className="page-head">
        <h1>{teamName}</h1>
      </div>
      <p className="lead">Everyone here sees the same invoices and deliveries.</p>
      <ul className="people">
        {members.map((m) => (
          <li key={m.id}>
            {m.name}
            {m.role === "owner" && <span className="tag">Owner</span>}
          </li>
        ))}
      </ul>
      {inviteCode && (
        <section className="block">
          <h2>Invite a teammate</h2>
          <p>Ask them to create an account with this code. Anyone who has it can join, so share it only with your team.</p>
          <p className="invite code">{inviteCode}</p>
          <ConfirmButton label="Replace this code" question="Make a new code? The current one stops working." confirmLabel="Replace code" onConfirm={() => replace.mutate()} />
        </section>
      )}
      {account.data.role === "owner" && <EmailInvoices intake={account.data.emailIntake} refresh={() => void account.refetch()} />}
      {account.data.role === "owner" && <WarehouseLayout />}
      {account.data.role === "owner" && <TrainingData />}
      <section className="block">
        <h2>Your account</h2>
        <p>
          {name}, {email}
        </p>
        <button type="button" className="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
          Sign out
        </button>
      </section>
    </>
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

/** The rack layout for the 3D view, edited as an Excel file. Only the owner sees it. */
function WarehouseLayout() {
  const layout = trpc.stock.layout.useQuery();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  if (!layout.data) return null;
  const l = layout.data;
  const upload = async (file: File) => {
    setBusy(true);
    setProblem("");
    try {
      const response = await fetch("/api/warehouse/layout.xlsx", { method: "POST", body: file, headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) } });
      const body = (await response.json()) as { message?: string; placedByApp?: number; grown?: boolean };
      if (!response.ok) throw new Error(body.message ?? "The layout wasn't saved. Try again.");
      toast(body.grown ? "Layout saved. It was too small for every product, so an aisle was added." : "Layout saved");
      await refreshAll();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  const { aisles, racksPerAisle, shelvesPerRack, binsPerShelf } = l.size;
  return (
    <section className="block">
      <h2>Warehouse layout for the 3D view</h2>
      <p>
        Used only to draw the warehouse. Stock doesn't depend on it, and the team doesn't see it. Every product in stock gets a bin by itself.
      </p>
      <p>
        {aisles} {aisles === 1 ? "aisle" : "aisles"} × {racksPerAisle} {racksPerAisle === 1 ? "rack" : "racks"} × {shelvesPerRack}{" "}
        {shelvesPerRack === 1 ? "shelf" : "shelves"} × {binsPerShelf} {binsPerShelf === 1 ? "bin" : "bins"}: {l.used} of {l.bins} bins used.{" "}
        {l.uploaded ? `Last uploaded by ${l.uploaded.name}, ${when(l.uploaded.at)}.` : "Set by Stockroom."}
      </p>
      {problem && (
        <div className="notice notice-bad" role="alert">
          <p>{problem}</p>
        </div>
      )}
      <div className="actions">
        <a className="button" href="/api/warehouse/layout.xlsx" download>
          <Download aria-hidden /> Download layout (Excel)
        </a>
        <button type="button" className="button" disabled={busy} onClick={() => picker.current?.click()}>
          <Upload aria-hidden /> {busy ? "Uploading…" : "Upload changed layout"}
        </button>
        <input
          ref={picker}
          type="file"
          hidden
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void upload(file);
          }}
        />
      </div>
    </section>
  );
}
