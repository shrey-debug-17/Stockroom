import { ArrowLeft, ImageUp, Globe, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "wouter";
import { messageOf, refreshAll, trpc, uploadFile } from "../api";
import { Nameplate } from "../components/Nameplate";
import { InvoiceRows } from "../components/status";
import { toast } from "../components/toast";
import { Field, Loading, LoadError, show } from "../components/ui";

export function SupplierPage({ supplierKey }: { supplierKey: string }) {
  const supplier = trpc.suppliers.get.useQuery({ key: supplierKey });
  if (supplier.isPending) return <Loading what="supplier" />;
  if (supplier.isError) return <LoadError title="Supplier" back={{ href: "/invoices", label: "All suppliers" }} error={supplier.error} retry={() => void supplier.refetch()} />;
  const s = supplier.data;
  const figures = [
    ["Invoices", show(s.invoiceCount)],
    ["Ordered", `${show(s.totals.ordered)} units`],
    ["Received", `${show(s.totals.received)} units`],
    ["Still to come", `${show(s.totals.pending)} units`],
    ...(s.totals.excess > 0 ? [["Too many", `${show(s.totals.excess)} units`]] : []),
  ];
  return (
    <>
      <p className="back">
        <Link href="/invoices">
          <ArrowLeft aria-hidden /> All suppliers
        </Link>
      </p>
      <header className="supplier-head">
        <Nameplate name={s.name} logo={s.logo} supplierKey={s.key} size="large" />
        <div>
          <h1>{s.name}</h1>
          {s.website && (
            <a href={`https://${s.website}`} target="_blank" rel="noopener noreferrer" className="quiet">
              {s.website}
            </a>
          )}
        </div>
      </header>
      <dl className="readout">
        {figures.map(([name, value]) => (
          <div key={name} className={name === "Too many" ? "is-excess" : undefined}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {s.key !== "unknown" && <LogoSettings supplierKey={s.key} website={s.website} hasLogo={s.logo !== null} />}
      <h2 className="section-title">
        Invoices <span className="count-pill">{s.invoices.length}</span>
      </h2>
      <InvoiceRows invoices={s.invoices} showSupplier={false} />
    </>
  );
}

function LogoSettings({ supplierKey, website, hasLogo }: { supplierKey: string; website: string | null; hasLogo: boolean }) {
  const [address, setAddress] = useState(website ?? "");
  const [problem, setProblem] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const done = async (text: string) => {
    setProblem("");
    toast(text);
    await refreshAll();
  };
  const fail = (error: unknown) => setProblem(messageOf(error));
  const save = trpc.suppliers.setWebsite.useMutation({
    meta: { inline: true },
    onSuccess: (r) => done(r.logoFound ? "Website saved and logo added" : "Website saved. No logo was found there, so upload one."),
    onError: fail,
  });
  const setLogo = trpc.suppliers.setLogo.useMutation({ meta: { inline: true }, onSuccess: () => done("Logo added"), onError: fail });
  const remove = trpc.suppliers.removeLogo.useMutation({ meta: { inline: true }, onSuccess: () => done("Logo removed"), onError: fail });
  const busy = save.isPending || setLogo.isPending || remove.isPending;

  return (
    <details className="block logo-settings" open={!hasLogo}>
      <summary>Website and logo</summary>
      <form
        className="logo-form"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ key: supplierKey, website: address });
        }}
      >
        <Field label="Website" value={address} onChange={setAddress} hint={{ kind: "note", text: "Stockroom fetches the company's logo from its website, for example autonics.com." }} />
        <div className="actions">
          <button type="submit" className="button button-main" disabled={busy}>
            <Globe aria-hidden /> {save.isPending ? "Finding logo…" : "Save and find logo"}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => picker.current?.click()}>
            <ImageUp aria-hidden /> {setLogo.isPending ? "Uploading…" : "Upload logo"}
          </button>
          {hasLogo && (
            <button type="button" className="link" disabled={busy} onClick={() => remove.mutate({ key: supplierKey })}>
              <Trash2 aria-hidden /> Remove logo
            </button>
          )}
        </div>
        {problem && <p className="form-error" role="alert">{problem}</p>}
        <input
          ref={picker}
          type="file"
          hidden
          accept="image/jpeg,image/png,image/webp"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) uploadFile(file).then((fileId) => setLogo.mutate({ key: supplierKey, fileId }), fail);
          }}
        />
      </form>
    </details>
  );
}
