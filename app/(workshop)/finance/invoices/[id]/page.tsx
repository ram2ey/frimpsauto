import { Fragment } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { paymentMethods } from "@/lib/payment-details";
import { Role } from "@/generated/prisma/client";
import { addLabor, issueInvoice, markInvoicePaid, recordPayment } from "@/app/billing-actions";
import { requireRole } from "@/lib/auth";
import { db } from "@/lib/db";
import { date, money } from "@/lib/format";
import { proformaReference } from "@/lib/invoice-pdf";
import { missingCommissionReason, ratePercent } from "@/lib/commission";
import { invoiceFilename, invoiceShareText } from "@/lib/share-text";
import { SharePdfButton } from "@/components/share-pdf-button";
import { InvoiceLineItems } from "@/components/invoice-line-items";
import { PrintButton } from "@/components/print-button";
import { SubmitButton } from "@/components/submit-button";

export default async function InvoiceDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireRole([Role.FINANCE]);
  const isAdmin = user.role === Role.ADMIN;
  const { id } = await params;
  const [invoice, business] = await Promise.all([
    db.invoice.findUnique({
      where: { id },
      include: {
        job: { include: { customer: true, vehicle: { include: { model: true } }, proforma: { include: { items: true } }, technician: { select: { name: true, commissionBps: true } } } },
        commission: { include: { technician: { select: { name: true } }, payout: { select: { id: true, number: true } } } },
        items: { orderBy: { createdAt: "asc" } },
        payments: { orderBy: { paidAt: "desc" } },
        writtenOffBy: { select: { name: true } },
      },
    }),
    db.businessProfile.findUnique({ where: { id: "primary" } }),
  ]);
  if (!invoice) notFound();

  const total = invoice.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0);
  const paid = invoice.payments.reduce((sum, payment) => sum + payment.amountCents, 0);
  const writtenOff = invoice.writtenOffCents;
  const balance = total - paid - writtenOff;
  const payment = paymentMethods(business);
  const { proforma } = invoice.job;
  const quoted = proforma?.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0) ?? 0;

  return (
    <main className="content">
      {/* Printable Business Letterhead */}
      <div className="print-only print-doc-header">
        <div>
          <h2>{business?.name || "FRIMPS AUTO"}</h2>
          <p style={{ margin: "2px 0 0", fontSize: "0.78rem", color: "#4b5563" }}>
            Mercedes-Benz Specialist Workshop
          </p>
          {business?.address && (
            <p style={{ margin: "2px 0 0", fontSize: "0.75rem", color: "#6b7280" }}>
              {business.address}
            </p>
          )}
        </div>
        <div style={{ textAlign: "right", fontSize: "0.78rem", color: "#4b5563" }}>
          {business?.phone && <p style={{ margin: 0 }}>Tel: {business.phone}</p>}
          {business?.email && <p style={{ margin: "2px 0 0" }}>{business.email}</p>}
          <p style={{ margin: "4px 0 0", fontWeight: 600, color: "#111827" }}>
            Date: {date(invoice.issuedAt || invoice.createdAt)}
          </p>
        </div>
      </div>

      {/* Screen & Print Document Header */}
      <div className="page-head">
        <div>
          <h1>Invoice INV-{String(invoice.number).padStart(5, "0")}</h1>
          <p className="subtitle">
            Job #{String(invoice.job.number).padStart(5, "0")} · {invoice.job.customer.name}
          </p>
        </div>
        <div className="row wrap">
          <span className={`pill ${invoice.status.toLowerCase()}`}>{invoice.status.toLowerCase()}</span>
          <PrintButton label="Print" />
          <a className="btn btn-primary" href={`/api/invoices/${id}/download`} download>
            Download PDF
          </a>
          <SharePdfButton
            url={`/api/invoices/${id}/download`}
            filename={invoiceFilename(invoice.number)}
            title={`Invoice INV-${String(invoice.number).padStart(5, "0")}`}
            text={invoiceShareText(business?.name, invoice.number, total, balance)}
          />
          <Link className="btn btn-secondary" href="/finance">
            Finance
          </Link>
        </div>
      </div>

      {/* Customer & Vehicle Summary Box for Handover */}
      <div className="print-only card mb" style={{ fontSize: "8.5pt" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 12 }}>
          <div>
            <strong style={{ color: "#374151", display: "block", marginBottom: 2 }}>Bill To:</strong>
            <div style={{ fontWeight: 600, color: "#111827" }}>{invoice.job.customer.name}</div>
            <div style={{ color: "#4b5563" }}>{invoice.job.customer.phone}</div>
            {invoice.job.customer.email && <div style={{ color: "#4b5563" }}>{invoice.job.customer.email}</div>}
          </div>
          <div>
            <strong style={{ color: "#374151", display: "block", marginBottom: 2 }}>Vehicle Specifications:</strong>
            <div style={{ fontWeight: 600, color: "#111827" }}>
              Mercedes-Benz · {invoice.job.vehicle.year} {invoice.job.vehicle.model?.name || invoice.job.vehicle.customModel}
            </div>
            <div style={{ color: "#4b5563" }}>
              Plate: {invoice.job.vehicle.plate || "—"} · VIN: {invoice.job.vehicle.vin || "—"}
            </div>
            {invoice.job.mileage && (
              <div style={{ color: "#4b5563" }}>Odometer: {invoice.job.mileage.toLocaleString()} km</div>
            )}
          </div>
        </div>
      </div>

      <div className="grid three mb">
        <div className="card stat">
          <div className="label">Invoice total</div>
          <div className="value">{money(total)}</div>
        </div>
        <div className="card stat">
          <div className="label">Payments</div>
          <div className="value">{money(paid)}</div>
        </div>
        <div className="card stat">
          <div className="label">Balance due</div>
          <div className="value">{money(balance)}</div>
        </div>
      </div>

      {invoice.commission ? (
        <p className="muted no-print mb" style={{ fontSize: "0.85rem" }}>
          Commission to {invoice.commission.technician.name}: <strong>{money(invoice.commission.amountCents)}</strong> ({ratePercent(invoice.commission.rateBps)} of {money(invoice.commission.laborCents)} labour)
          {" · "}
          {invoice.commission.payout ? (
            <>paid on <Link className="text-link" href={`/finance/commissions/payouts/${invoice.commission.payout.id}`}>PAY-{String(invoice.commission.payout.number).padStart(5, "0")}</Link></>
          ) : (
            "not paid out yet"
          )}
        </p>
      ) : invoice.status !== "PAID" && invoice.job.technician ? (
        <p className="muted no-print mb" style={{ fontSize: "0.85rem" }}>
          {invoice.job.technician.name} earns commission on this invoice&apos;s labour lines once it is paid in full.
        </p>
      ) : invoice.status === "PAID" ? (
        <p className="muted no-print mb" style={{ fontSize: "0.85rem" }}>
          No technician commission on this invoice: {missingCommissionReason(invoice) ?? "it was paid before a rate was set."}{" "}
          <Link className="text-link" href="/finance/commissions">Technician commissions</Link>
        </p>
      ) : null}

      {proforma && (
        <p className="muted no-print mb" style={{ fontSize: "0.85rem" }}>
          Quoted on <Link className="text-link" href={`/finance/proformas/${proforma.id}`}>{proformaReference(proforma.number, proforma.revision)}</Link> ({proforma.status.toLowerCase()}): <strong>{money(quoted)}</strong>
          {" · "}Invoice {total === quoted ? "matches the quote" : <>is <strong>{money(Math.abs(total - quoted))}</strong> {total > quoted ? "above" : "below"} the quote</>}
        </p>
      )}

      <section className="card mb">
        <div className="section-title">
          <h2>Line items</h2>
          <small>
            {invoice.job.vehicle.year} {invoice.job.vehicle.model?.name || invoice.job.vehicle.customModel}
          </small>
        </div>
        <InvoiceLineItems
          items={invoice.items}
          status={invoice.status}
          isAdmin={isAdmin}
        />
      </section>

      {balance > 0 && payment.length > 0 && (
        <section className="card mb">
          <div className="section-title"><h2>Payment details</h2></div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 16 }}>
            {payment.map(method => (
              <div key={method.title}>
                <strong style={{ display: "block", marginBottom: 4 }}>{method.title}</strong>
                <dl className="detail-list">
                  {method.lines.map(line => (
                    <Fragment key={line.label}>
                      <dt>{line.label}</dt>
                      <dd style={{ fontWeight: line.label.includes("number") || line.label === "Number" ? 600 : undefined }}>{line.value}</dd>
                    </Fragment>
                  ))}
                </dl>
              </div>
            ))}
          </div>
          <p className="muted" style={{ margin: "8px 0 0", fontSize: "0.8rem" }}>
            Please use INV-{String(invoice.number).padStart(5, "0")} as the payment reference.
          </p>
        </section>
      )}

      {invoice.status === "DRAFT" && (
        <div className="grid two mb no-print">
          <section className="card">
            <h2>Add charge</h2>
            <form action={addLabor.bind(null, id)} className="stack">
              <div>
                <label htmlFor="type">Type</label>
                <select id="type" name="type" defaultValue="LABOR">
                  <option value="LABOR">Labor / service</option>
                  <option value="ITEM">Item (e.g. part bought outside)</option>
                </select>
                <small className="muted" style={{ display: "block", marginTop: 4 }}>
                  Technician commission is paid on Labor lines only.
                </small>
              </div>
              <div>
                <label htmlFor="description">Description</label>
                <input id="description" name="description" required maxLength={250} />
              </div>
              <div className="form-grid">
                <div>
                  <label htmlFor="quantity">Quantity</label>
                  <input id="quantity" name="quantity" type="number" min="1" step="1" defaultValue="1" required />
                </div>
                <div>
                  <label htmlFor="price">Unit price</label>
                  <input id="price" name="price" type="number" min="0" step="0.01" required />
                </div>
              </div>
              <SubmitButton pendingLabel="Adding charge..." style={{ alignSelf: "start" }}>
                Add charge
              </SubmitButton>
            </form>
          </section>
          <section className="card">
            <h2>Issue invoice</h2>
            <dl className="detail-list">
              <dt>Job status</dt>
              <dd>{invoice.job.status.replaceAll("_", " ")}</dd>
              <dt>Issued</dt>
              <dd>{date(invoice.issuedAt)}</dd>
            </dl>
            <form action={issueInvoice.bind(null, id)} className="mt">
              <SubmitButton
                className="btn btn-teal"
                disabled={invoice.job.status !== "COMPLETED" || !invoice.items.length}
                pendingLabel="Issuing invoice..."
              >
                Issue invoice
              </SubmitButton>
            </form>
          </section>
        </div>
      )}

      <div className="grid two">
        <section className="card">
          <h2>Payments</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Method</th>
                  <th scope="col">Reference</th>
                  <th scope="col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {invoice.payments.map((payment) => (
                  <tr key={payment.id}>
                    <td>{date(payment.paidAt)}</td>
                    <td>{payment.method}{payment.isDeposit && <> <span className="pill">deposit</span></>}</td>
                    <td>{payment.reference || "—"}</td>
                    <td>{money(payment.amountCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!invoice.payments.length && <div className="empty">No payments recorded.</div>}
          </div>
          {writtenOff > 0 && (
            <p className="notice" style={{ marginTop: 12, marginBottom: 0 }}>
              <strong>Marked as paid with {money(writtenOff)} not collected</strong>
              {invoice.writtenOffAt && <> on {date(invoice.writtenOffAt)}</>}
              {invoice.writtenOffBy && <> by {invoice.writtenOffBy.name}</>}.
              {invoice.writeOffReason && <> Reason: {invoice.writeOffReason}</>}
            </p>
          )}
        </section>

        {invoice.status !== "DRAFT" && balance > 0 && (
          <section className="card no-print">
            <h2>Record payment</h2>
            <form action={recordPayment.bind(null, id)} className="stack">
              <div>
                <label htmlFor="amount">Amount</label>
                <input
                  id="amount"
                  name="amount"
                  type="number"
                  min="0.01"
                  max={(balance / 100).toFixed(2)}
                  step="0.01"
                  required
                />
              </div>
              <div>
                <label htmlFor="method">Method</label>
                <select id="method" name="method" required>
                  <option value="Cash">Cash</option>
                  <option value="Card">Card</option>
                  <option value="Bank transfer">Bank transfer</option>
                  <option value="Mobile money">Mobile money</option>
                </select>
              </div>
              <div>
                <label htmlFor="reference">Reference (optional)</label>
                <input id="reference" name="reference" maxLength={100} />
              </div>
              <SubmitButton pendingLabel="Recording payment..." style={{ alignSelf: "start" }}>
                Record payment
              </SubmitButton>
            </form>
            <div className="divider" />
            <h3>Mark as paid</h3>
            <p className="muted" style={{ margin: "0 0 8px", fontSize: "0.85rem" }}>
              Close this invoice without collecting the remaining <strong>{money(balance)}</strong>, for example after a discount.
              The amount is recorded as not collected, and the technician&apos;s commission is earned on the full labour.
            </p>
            <form action={markInvoicePaid.bind(null, id)} className="stack">
              <div>
                <label htmlFor="reason">Reason</label>
                <input id="reason" name="reason" required maxLength={500} placeholder="e.g. Discount agreed with customer" />
              </div>
              <SubmitButton className="btn btn-secondary" pendingLabel="Marking as paid..." style={{ alignSelf: "start" }}>
                Mark as paid
              </SubmitButton>
            </form>
          </section>
        )}
      </div>

      {/* Printable Counter Footer */}
      <footer className="print-only print-doc-footer">
        <p style={{ margin: 0, fontWeight: 500 }}>
          Thank you for choosing Frimps Auto · Mercedes-Benz Specialist Care
        </p>
        <p style={{ margin: "2px 0 0", color: "#9ca3af" }}>
          Official receipt for services rendered. Inquiries: {business?.phone || "+233543263981"}
        </p>
      </footer>
    </main>
  );
}
