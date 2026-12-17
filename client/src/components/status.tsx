import { Mail } from "lucide-react";
import { Link } from "wouter";
import { formatDay } from "../../../shared/dates";
import { show } from "./ui";

/**
 * Status lamps, the way a control panel shows state: green running, amber needs a look,
 * red stopped, grey off. The words always come with the colour.
 */
export type Lamp = "off" | "run" | "wait" | "stop" | "check";

export function Status({ lamp, children }: { lamp: Lamp; children: React.ReactNode }) {
  return <span className={`tag lamp-${lamp}`}>{children}</span>;
}

export const PROGRESS = {
  "not-started": ["Nothing received yet", "off"],
  partial: ["Partly received", "wait"],
  complete: ["All received", "run"],
  excess: ["Too many received", "stop"],
} as const satisfies Record<string, readonly [string, Lamp]>;

export interface InvoiceRow {
  id: string;
  status: "draft" | "confirmed";
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  progress: keyof typeof PROGRESS;
  totals: { ordered: number; received: number };
  fromEmail?: boolean;
}

export function InvoiceRows({ invoices, showSupplier = true }: { invoices: InvoiceRow[]; showSupplier?: boolean }) {
  return (
    <ul className="rows">
      {invoices.map((invoice) => {
        const [label, lamp] = PROGRESS[invoice.progress];
        const draft = invoice.status === "draft";
        return (
          <li key={invoice.id}>
            <Link href={`/invoices/${invoice.id}`} className="row">
              <span className="row-main">
                <strong className="code">{invoice.invoiceNumber || "No invoice number yet"}</strong>
                {showSupplier && <span>{invoice.supplier || "Supplier not read yet"}</span>}
                {invoice.fromEmail && (
                  <span className="via-mail">
                    <Mail aria-hidden /> From email
                  </span>
                )}
              </span>
              <span className="row-side">
                <span>{formatDay(invoice.invoiceDate)}</span>
                {!draft && (
                  <span>
                    {show(invoice.totals.received)} of {show(invoice.totals.ordered)} received
                  </span>
                )}
              </span>
              {draft ? <Status lamp="check">Needs review</Status> : <Status lamp={lamp}>{label}</Status>}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
