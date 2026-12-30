import { Images } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { api, messageOf, refreshAll, trpc, type Batch } from "../api";
import { uploadPhoto } from "../photos";
import { CameraButton } from "../components/CameraButton";
import { ItemCard } from "../components/ItemCard";
import { toast } from "../components/toast";
import { LoadError, Loading, when } from "../components/ui";
import { warmUp } from "../ocr/counter";
import { startLabelReading } from "../readings";

export function BatchPage({ id }: { id: string }) {
  const query = trpc.receiving.batch.useQuery({ id });
  const gallery = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(0);
  useEffect(warmUp, []);
  const addByHand = trpc.receiving.addItem.useMutation({ onSuccess: refreshAll });

  const add = async (files: File[]) => {
    setUploading((n) => n + files.length);
    for (const file of files) {
      try {
        const fileId = await uploadPhoto(file);
        const photoId = await api.receiving.addItem.mutate({ batchId: id, fileId });
        startLabelReading(photoId, fileId, 0, /^image\//.test(file.type) ? file : undefined);
        await refreshAll();
      } catch (error) {
        toast(`${file.name}: ${messageOf(error)}`, "error");
      }
      setUploading((n) => n - 1);
    }
  };

  if (query.isPending) return <Loading what="delivery" />;
  if (query.isError) return <LoadError title="Delivery" back={{ href: "/receiving", label: "All deliveries" }} error={query.error} retry={() => void query.refetch()} />;
  const batch = query.data;

  return (
    <>
      <p className="back">
        {batch.invoice ? <Link href={`/invoices/${batch.invoice.id}`}>Invoice {batch.invoice.invoiceNumber}</Link> : <Link href="/receiving">All deliveries</Link>}
      </p>
      <div className="page-head">
        <h1>{batch.name}</h1>
        {batch.sample && <span className="tag">Sample</span>}
      </div>
      {batch.sample ? (
        <p className="lead">This shows what a read label looks like. It isn't linked to any invoice and never changes a balance.</p>
      ) : (
        <>
          <p className="quiet">
            Started by {batch.createdBy}, {when(batch.createdAt)}
          </p>
          <InvoiceLink batch={batch} />
          <div className="actions shoot">
            <CameraButton label="Photograph a label" className="button button-main button-big" onPhoto={(photo) => void add([photo])} />
            <button type="button" className="button" onClick={() => gallery.current?.click()}>
              <Images aria-hidden /> Choose photos
            </button>
            <button type="button" className="link" disabled={addByHand.isPending} onClick={() => addByHand.mutate({ batchId: id, fileId: null })}>
              Add without a photo
            </button>
            <input
              ref={gallery}
              type="file"
              hidden
              multiple
              accept="image/jpeg,image/png,image/webp"
              onChange={(e) => {
                void add([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
          </div>
          {uploading > 0 && (
            <p className="quiet" role="status">
              Uploading {uploading} {uploading === 1 ? "photo" : "photos"}…
            </p>
          )}
        </>
      )}
      {batch.items.length === 0 && uploading === 0 && (
        <div className="empty">
          <h2>Photograph the first carton label</h2>
          <p>Fill the frame with the label and keep it flat. You'll check what was read and enter the number of boxes.</p>
        </div>
      )}
      <ul className="items">
        {batch.items.map((item) => (
          <li key={item.id}>
            <ItemCard item={item} batch={batch} />
          </li>
        ))}
      </ul>
    </>
  );
}

function InvoiceLink({ batch }: { batch: Batch }) {
  const [choosing, setChoosing] = useState(false);
  const [search, setSearch] = useState("");
  const list = trpc.invoices.list.useQuery({ search }, { enabled: choosing });
  const link = trpc.receiving.linkBatch.useMutation({
    onSuccess: async () => {
      setChoosing(false);
      await refreshAll();
    },
  });

  if (choosing) {
    return (
      <div className="linker">
        <label className="search">
          <input type="search" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Invoice number or supplier" aria-label="Find the invoice for this delivery" />
        </label>
        {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
        {list.data?.invoices.length === 0 && <p className="quiet">No invoice found. Add it under Invoices first.</p>}
        <ul className="choices">
          {list.data?.invoices.slice(0, 8).map((i) => (
            <li key={i.id}>
              <button type="button" onClick={() => link.mutate({ batchId: batch.id, invoiceId: i.id })} disabled={link.isPending}>
                <strong className="code">{i.invoiceNumber || "No number yet"}</strong>
                <span>
                  {i.supplier} {i.status === "draft" && <span className="tag tag-check">Needs review</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <div className="actions">
          {batch.invoice && (
            <button type="button" className="button" onClick={() => link.mutate({ batchId: batch.id, invoiceId: null })}>
              Unlink
            </button>
          )}
          <button type="button" className="button" onClick={() => setChoosing(false)}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  if (!batch.invoice) {
    return (
      <div className="notice">
        <p>Not linked to an invoice yet. You can add photos now, but nothing counts until you link one.</p>
        <button type="button" className="button" onClick={() => setChoosing(true)}>
          Link invoice
        </button>
      </div>
    );
  }
  return (
    <div className={batch.invoice.status === "draft" ? "notice" : "linked"}>
      <p>
        Receiving against <Link href={`/invoices/${batch.invoice.id}`}><span className="code">{batch.invoice.invoiceNumber || "an unread invoice"}</span></Link> {batch.invoice.supplier}
        {batch.invoice.status === "draft" && <><br />Confirm this invoice before counting anything against it.</>}
      </p>
      {!batch.items.some((i) => i.receipt) && (
        <button type="button" className="link" onClick={() => setChoosing(true)}>
          Change
        </button>
      )}
    </div>
  );
}
