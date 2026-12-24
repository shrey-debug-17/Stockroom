import { Check, FileDown, PackagePlus, Plus, Trash2, Undo2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { Procedures } from "../api-contract";
import { Link } from "wouter";
import { messageOf, queryClient, trpc } from "../api";
import { orFromServer, photoUrl, uploadPhoto } from "../photos";
import { CameraButton } from "./CameraButton";
import { toast } from "./toast";
import { ConfirmButton, LoadError, Loading, show, when } from "./ui";

type Dispatch = Procedures["dispatch.get"]["output"];
type Photo = Dispatch["photos"][number];
type Box = Photo["boxes"][number];

/** Dispatch changes stock and the challan, so every screen that shows them reloads. */
async function refresh() {
  await Promise.all(["dispatch", "challans", "stock", "reports", "bills"].map((scope) => queryClient.invalidateQueries({ queryKey: [[scope]] })));
}

/**
 * Packing a challan in the store: photograph what's going out, then for each photo add its boxes
 * and the products and quantities in each box. Confirming is only possible when the packing
 * matches the challan, and takes the goods out of stock.
 */
export function DispatchSection({ challanId }: { challanId: string }) {
  const query = trpc.dispatch.get.useQuery({ challanId });
  const d = query.data;
  if (query.isPending) return <Loading what="dispatch" />;
  if (query.isError) return <LoadError error={query.error} retry={() => void query.refetch()} />;
  if (!d) return null;
  return (
    <section className="block dispatch">
      <h2>Dispatch</h2>
      {d.state === "register" || d.state === "none" ? <Gone d={d} /> : d.state === "dispatched" ? <Dispatched d={d} /> : <Packing d={d} />}
    </section>
  );
}

/** There's nothing to pack: its goods left without it, or don't leave, or nobody has said yet what the challan is. */
function Gone({ d }: { d: Dispatch }) {
  const me = trpc.auth.me.useQuery();
  const undo = trpc.dispatch.undo.useMutation({ onSuccess: () => void refresh().then(() => toast("The challan is waiting to be packed again")) });
  if (!d.markedSent) {
    return (
      <p>
        {d.state === "none" ? "Nothing on this challan is waiting to be packed." : "These goods left without being packed in Stockroom, so there's nothing to pack. Stock follows the register."} <Link href={`/stock/challans/${d.challanId}`}>See the challan</Link>
      </p>
    );
  }
  return (
    <>
      <p>
        Marked as already sent by {d.markedSent.name}, {when(d.markedSent.at)}. It wasn't packed in Stockroom, so stock follows the register.
      </p>
      {me.data?.role === "owner" && (
        <ConfirmButton label="Undo" question="Put this challan back to be packed? Units it took out of stock go back in." confirmLabel="Put it back" onConfirm={() => undo.mutate({ challanId: d.challanId })} />
      )}
    </>
  );
}

function Dispatched({ d }: { d: Dispatch }) {
  const me = trpc.auth.me.useQuery();
  const undo = trpc.dispatch.undo.useMutation({ onSuccess: () => void refresh().then(() => toast("Dispatch undone. The goods are back in stock.")) });
  return (
    <>
      <div className="notice notice-good">
        <p>
          <Check aria-hidden /> Packed and ready for dispatch. Confirmed by {d.confirmed?.name}, {d.confirmed ? when(d.confirmed.at) : ""}. {d.trial ? "Out on trial, and out of stock until it comes back." : "Taken out of stock."}
        </p>
        <a className="button" href={`/api/dispatch/${d.challanId}/slip.pdf`}>
          <FileDown aria-hidden /> Packing slip
        </a>
        {me.data?.role === "owner" && (
          <button
            type="button"
            className="button"
            disabled={undo.isPending}
            onClick={() => {
              if (window.confirm("Undo this dispatch? The goods go back into stock, and the dispatch opens again with its photos and boxes to fix and confirm.")) {
                undo.mutate({ challanId: d.challanId });
              }
            }}
          >
            <Undo2 aria-hidden /> {undo.isPending ? "Undoing…" : "Undo dispatch"}
          </button>
        )}
      </div>
      <ChangedSince changes={d.changes} />
      <UndoHistory d={d} />
      <Checklist d={d} />
      {d.photos.map((p, i) => (
        <PhotoCard key={p.id} challanId={d.challanId} photo={p} n={i + 1} d={d} locked />
      ))}
    </>
  );
}

function Packing({ d }: { d: Dispatch }) {
  const [busy, setBusy] = useState(false);
  const addPhoto = async (file: File) => {
    setBusy(true);
    try {
      const fileId = await uploadPhoto(file);
      await trpc.dispatch.addPhoto.mutate({ challanId: d.challanId, fileId });
      await refresh();
    } catch (error) {
      toast(messageOf(error), "error");
    } finally {
      setBusy(false);
    }
  };
  const confirm = trpc.dispatch.confirm.useMutation({ onSuccess: () => void refresh().then(() => toast("Packed and ready for dispatch. Stock updated.")) });

  const said = d.said && (
    <div className="notice">
      <p>
        The register already says {d.said === "bill" ? "this is billed" : "this came back"}, but its packing was never confirmed. Confirm what was packed, or if it left some other way, the owner marks it as already sent.
      </p>
      <AlreadySent challanId={d.challanId} />
    </div>
  );

  if (d.photos.length === 0) {
    return (
      <>
        {said}
        <UndoHistory d={d} />
        <p>Photograph the products going out on this challan. Then add the boxes in the photo and what's in each box.</p>
        <Checklist d={d} />
        <CameraButton label={busy ? "Uploading…" : "Photograph products"} className="button button-main button-big" disabled={busy} onPhoto={(f) => void addPhoto(f)} />
        {!said && <AlreadySent challanId={d.challanId} />}
      </>
    );
  }
  return (
    <>
      {said}
      <UndoHistory d={d} />
      <Checklist d={d} />
      {d.photos.map((p, i) => (
        <PhotoCard key={p.id} challanId={d.challanId} photo={p} n={i + 1} d={d} />
      ))}
      <div className="dispatch-actions">
        <CameraButton label={busy ? "Uploading…" : "Add another photo"} className="button" disabled={busy} onPhoto={(f) => void addPhoto(f)} />
      </div>
      {d.problems.length > 0 && (
        <div className="notice" role="status">
          <p>
            <strong>Before dispatch:</strong>
          </p>
          <ul className="problem-list">
            {d.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      <button type="button" className="button button-main button-big" disabled={!d.ready || confirm.isPending} onClick={() => confirm.mutate({ challanId: d.challanId })}>
        <Check aria-hidden /> {confirm.isPending ? "Confirming…" : "Confirm packed, ready for dispatch"}
      </button>
      {d.ready && <p className="quiet">Confirming takes these products out of stock.{d.trial && " They come back into it when they are returned."} Only the team owner can undo it.</p>}
    </>
  );
}

/** For the owner: goods that left without being packed here, so the challan doesn't wait for ever and keep them in stock. */
function AlreadySent({ challanId }: { challanId: string }) {
  const me = trpc.auth.me.useQuery();
  const mark = trpc.dispatch.markSent.useMutation({ onSuccess: () => void refresh().then(() => toast("Marked as already sent")) });
  if (me.data?.role !== "owner") return null;
  return (
    <ConfirmButton
      label="These goods already left"
      question="Mark this challan as already sent, without packing it here? Stock then follows the register's quantities."
      confirmLabel="Mark as sent"
      onConfirm={() => mark.mutate({ challanIds: [challanId] })}
    />
  );
}

/** What the register says now against what was packed and sent. Stock follows what was sent. */
export function ChangedSince({ changes }: { changes: string[] }) {
  if (changes.length === 0) return null;
  return (
    <div className="notice" role="status">
      <div>
        <p>
          <strong>The register was changed after this was dispatched.</strong> Stock counts what went out. If the register is right, the owner can undo the dispatch and it can be packed again.
        </p>
        <ul className="problems">
          {changes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function UndoHistory({ d }: { d: Dispatch }) {
  if (d.undone.length === 0) return null;
  return (
    <ul className="quiet undo-history">
      {d.undone.map((u) => (
        <li key={u.by.at}>
          Dispatch by {u.confirmed.name} ({when(u.confirmed.at)}) was undone by {u.by.name}, {when(u.by.at)}.
        </li>
      ))}
    </ul>
  );
}

/** Each product on the challan: how many are packed against how many the challan says. */
function Checklist({ d }: { d: Dispatch }) {
  return (
    <ul className="rows dispatch-check">
      {d.products.map((p) => {
        const done = p.required !== null && Math.abs(p.packed - p.required) < 1e-6;
        const over = p.required !== null && p.packed > p.required + 1e-6;
        return (
          <li key={p.key} className="row">
            <span className="row-main">
              <strong className="code">{p.model}</strong>
              {p.name && <span>{p.name}</span>}
            </span>
            <span className={`tag ${done ? "tag-good" : over ? "tag-bad" : p.packed > 0 ? "tag-wait" : ""}`}>
              {show(p.packed)} of {p.required === null ? "?" : show(p.required)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function PhotoCard({ challanId, photo, n, d, locked = false }: { challanId: string; photo: Photo; n: number; d: Dispatch; locked?: boolean }) {
  const removePhoto = trpc.dispatch.removePhoto.useMutation({ onSuccess: refresh });
  const addBox = trpc.dispatch.addBox.useMutation({ onSuccess: refresh });
  return (
    <article className="dispatch-photo">
      <header className="dispatch-photo-head">
        <h3>Photo {n}</h3>
        {!locked && (
          <button
            type="button"
            className="link"
            disabled={removePhoto.isPending}
            onClick={() => {
              if (photo.boxes.length === 0 || window.confirm(`Remove photo ${n} and its ${photo.boxes.length === 1 ? "box" : `${photo.boxes.length} boxes`}?`)) {
                removePhoto.mutate({ challanId, photoId: photo.id });
              }
            }}
          >
            <Trash2 aria-hidden /> Remove photo
          </button>
        )}
      </header>
      {photo.removed ? (
        <p className="quiet">This photo was deleted 72 hours after upload to save space. What was packed is kept.</p>
      ) : (
        <a href={`/api/files/${photo.fileId}`} target="_blank" rel="noreferrer" className="dispatch-img">
          <img src={photoUrl(photo.fileId)} alt={`Products going out, photo ${n}`} loading="lazy" decoding="async" onError={orFromServer(photo.fileId)} />
        </a>
      )}
      {photo.boxes.map((b, i) => (
        <BoxCard key={b.id} challanId={challanId} photoId={photo.id} box={b} n={i + 1} d={d} locked={locked} />
      ))}
      {!locked && (
        <button type="button" className="button" disabled={addBox.isPending} onClick={() => addBox.mutate({ challanId, photoId: photo.id })}>
          <PackagePlus aria-hidden /> Add box
        </button>
      )}
    </article>
  );
}

function BoxCard({ challanId, photoId, box, n, d, locked }: { challanId: string; photoId: string; box: Box; n: number; d: Dispatch; locked: boolean }) {
  const removeBox = trpc.dispatch.removeBox.useMutation({ onSuccess: refresh });
  const removeItem = trpc.dispatch.removeItem.useMutation({ onSuccess: refresh });
  return (
    <div className="dispatch-box">
      <div className="dispatch-box-head">
        <strong>Box {n}</strong>
        {!locked && (
          <button type="button" className="link" aria-label={`Remove box ${n}`} disabled={removeBox.isPending} onClick={() => removeBox.mutate({ challanId, photoId, boxId: box.id })}>
            <X aria-hidden /> Remove box
          </button>
        )}
      </div>
      {box.items.length > 0 && (
        <ul className="dispatch-items">
          {box.items.map((item) => (
            <li key={item.key}>
              <span className="code">{item.model}</span>
              <span className="dispatch-qty">× {show(item.qty)}</span>
              {!locked && (
                <button type="button" className="icon-button" aria-label={`Remove ${item.model} from box ${n}`} disabled={removeItem.isPending} onClick={() => removeItem.mutate({ challanId, photoId, boxId: box.id, key: item.key })}>
                  <X aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!locked && <AddProduct challanId={challanId} photoId={photoId} boxId={box.id} d={d} first={box.items.length === 0} />}
    </div>
  );
}

/** Pick one of the challan's products and how many of it are in this box. */
function AddProduct({ challanId, photoId, boxId, d, first }: { challanId: string; photoId: string; boxId: string; d: Dispatch; first: boolean }) {
  const left = (p: Dispatch["products"][number]) => (p.required === null ? null : Math.max(0, p.required - p.packed));
  const firstOpen = d.products.find((p) => (left(p) ?? 1) > 0) ?? d.products[0];
  const [key, setKey] = useState(firstOpen?.key ?? "");
  const product = d.products.find((p) => p.key === key);
  // Once the picked product is all packed, move on to the next one still to pack.
  useEffect(() => {
    if (product && left(product) === 0 && firstOpen && firstOpen.key !== key && (left(firstOpen) ?? 1) > 0) setKey(firstOpen.key);
  }, [product, firstOpen, key]);
  const [qty, setQty] = useState("");
  const add = trpc.dispatch.addItem.useMutation({
    onSuccess: async () => {
      setQty("");
      await refresh();
    },
  });
  const amount = Number(qty);
  const valid = qty.trim() !== "" && Number.isFinite(amount) && amount > 0;
  return (
    <form
      className="dispatch-add"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && key) add.mutate({ challanId, photoId, boxId, key, qty: amount });
      }}
    >
      <label>
        <span>{first ? "Product in this box" : "Another product"}</span>
        <select value={key} onChange={(e) => setKey(e.target.value)}>
          {d.products.map((p) => {
            const l = left(p);
            return (
              <option key={p.key} value={p.key}>
                {p.model}
                {p.name ? ` – ${p.name}` : ""}
                {l === null ? "" : l > 0 ? ` (${show(l)} left)` : " (all packed)"}
              </option>
            );
          })}
        </select>
      </label>
      <label className="dispatch-qty-field">
        <span>Quantity</span>
        <input
          type="number"
          inputMode="decimal"
          min="0"
          step="any"
          value={qty}
          placeholder={product && left(product) ? show(left(product)!) : ""}
          onChange={(e) => setQty(e.target.value)}
        />
      </label>
      <button type="submit" className="button" disabled={!valid || add.isPending}>
        <Plus aria-hidden /> Add
      </button>
    </form>
  );
}
