"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { Location, Role } from "@/generated/prisma/client";
import { formAction, resultAction, serializable, success } from "@/lib/action";
import { assertRole } from "@/lib/auth";
import { UserError } from "@/lib/errors";
import { db } from "@/lib/db";
import { amountFromForm, money, positiveInt, text } from "@/lib/format";

const invoiceRef = (number: number) => `INV-${String(number).padStart(5, "0")}`;
import { recordCommission } from "@/lib/commission";

export async function ensureInvoice(jobId: string) {
  return formAction(async () => {
    await assertRole([Role.FINANCE]);
    const job = await db.job.findUnique({ where: { id: jobId } });
    if (!job) throw new UserError("Job not found.");
    const invoice = await db.invoice.upsert({ where: { jobId }, create: { jobId }, update: {} });
    redirect(`/finance/invoices/${invoice.id}`);
  });
}

/** Line types finance can add, edit and remove freely. PART lines are inventory-linked and admin-only. */
const FREE_LINE_TYPES = ["LABOR", "ITEM"] as const;
type FreeLineType = (typeof FREE_LINE_TYPES)[number];
const isFreeLine = (type: string): type is FreeLineType => (FREE_LINE_TYPES as readonly string[]).includes(type);

export async function addLabor(invoiceId: string, form: FormData) {
  return formAction(async () => {
    await assertRole([Role.FINANCE]);
    const type = String(form.get("type") || "LABOR");
    if (!isFreeLine(type)) throw new UserError("Choose a valid line type.");
    const description = text(form.get("description"), "Description", 250);
    const quantity = positiveInt(form.get("quantity"), "Quantity");
    const unitCents = amountFromForm(form.get("price"));
    await serializable(async tx => {
      const invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
      if (!invoice || invoice.status !== "DRAFT") throw new UserError("Only draft invoices can be edited.");
      await tx.invoiceItem.create({ data: { invoiceId, type, description, quantity, unitCents } });
    });
    await success(`Added "${description}": ${quantity} × ${money(unitCents)} = ${money(quantity * unitCents)}.`);
    revalidatePath(`/finance/invoices/${invoiceId}`);
    revalidatePath("/finance");
  });
}

export async function updateLabor(itemId: string, form: FormData) {
  return resultAction(async () => {
    await assertRole([Role.FINANCE]);
    const description = text(form.get("description"), "Description", 250);
    const quantity = positiveInt(form.get("quantity"), "Quantity");
    const unitCents = amountFromForm(form.get("price"));
    const item = await serializable(async tx => {
      const found = await tx.invoiceItem.findUnique({ where: { id: itemId }, include: { invoice: true } });
      if (!found || !isFreeLine(found.type) || found.invoice.status !== "DRAFT") throw new UserError("This line cannot be edited.");
      await tx.invoiceItem.update({ where: { id: itemId }, data: { description, quantity, unitCents } });
      return found;
    });
    await success(`Line updated: "${description}", ${quantity} × ${money(unitCents)}.`);
    revalidatePath(`/finance/invoices/${item.invoiceId}`);
    revalidatePath("/finance");
  });
}

export async function removeLabor(itemId: string) {
  return resultAction(async () => {
    await assertRole([Role.FINANCE]);
    const item = await serializable(async tx => {
      const found = await tx.invoiceItem.findUnique({ where: { id: itemId }, include: { invoice: true } });
      if (!found || !isFreeLine(found.type) || found.invoice.status !== "DRAFT") throw new UserError("This invoice line cannot be removed.");
      await tx.invoiceItem.delete({ where: { id: itemId } });
      return found;
    });
    await success(`Removed "${item.description}" from the invoice.`);
    revalidatePath(`/finance/invoices/${item.invoiceId}`);
    revalidatePath("/finance");
  });
}

export async function updatePartItem(itemId: string, form: FormData) {
  return resultAction(async () => {
    const actor = await assertRole([Role.ADMIN]);
    const newQty = positiveInt(form.get("quantity"), "Quantity");
    const unitCents = amountFromForm(form.get("price"));
    const description = text(form.get("description"), "Description", 250);
    const reason = String(form.get("reason") || "").trim().slice(0, 300) || "Admin invoice adjustment";

    const item = await serializable(async tx => {
      const found = await tx.invoiceItem.findUnique({
        where: { id: itemId },
        include: { invoice: { include: { job: true } } },
      });
      if (!found || found.type !== "PART" || found.invoice.status !== "DRAFT") {
        throw new UserError("Only parts on draft invoices can be edited by an admin.");
      }

      if (found.requestId) {
        const partRequest = await tx.partRequest.findUnique({
          where: { id: found.requestId },
          include: { part: true },
        });
        if (partRequest) {
          const delta = found.quantity - newQty; // positive: returning items; negative: taking more
          if (delta > 0) {
            // Returning delta items back to inventory stock
            await tx.part.update({
              where: { id: partRequest.partId },
              data: { stockQty: { increment: delta } },
            });
            await tx.stockMovement.create({
              data: {
                partId: partRequest.partId,
                userId: actor.id,
                location: Location.WORKSHOP,
                delta,
                reason: `Returned from Job #${found.invoice.job.number} (INV-${String(found.invoice.number).padStart(5, "0")}): ${reason}`,
              },
            });
            await tx.partRequest.update({
              where: { id: partRequest.id },
              data: { issuedQty: newQty },
            });
          } else if (delta < 0) {
            // Additional quantity needed from stock
            const additional = -delta;
            const updated = await tx.part.updateMany({
              where: { id: partRequest.partId, stockQty: { gte: additional } },
              data: { stockQty: { decrement: additional } },
            });
            if (!updated.count) {
              throw new UserError(`Insufficient stock. Only ${partRequest.part.stockQty} units available.`);
            }
            await tx.stockMovement.create({
              data: {
                partId: partRequest.partId,
                userId: actor.id,
                location: Location.WORKSHOP,
                delta: -additional,
                reason: `Additional units issued to Job #${found.invoice.job.number} (INV-${String(found.invoice.number).padStart(5, "0")}): ${reason}`,
              },
            });
            await tx.partRequest.update({
              where: { id: partRequest.id },
              data: { issuedQty: newQty },
            });
          }
        }
      }

      await tx.invoiceItem.update({
        where: { id: itemId },
        data: { description, quantity: newQty, unitCents },
      });

      return found;
    });

    await success(`Part line updated: "${description}", ${newQty} × ${money(unitCents)}. Workshop stock adjusted to match.`);
    revalidatePath(`/finance/invoices/${item.invoiceId}`);
    revalidatePath("/finance");
    revalidatePath("/inventory");
  });
}

export async function returnPartItem(itemId: string, form?: FormData) {
  return resultAction(async () => {
    const actor = await assertRole([Role.ADMIN]);
    const reason = form ? String(form.get("reason") || "").trim().slice(0, 300) : "";

    const item = await serializable(async tx => {
      const found = await tx.invoiceItem.findUnique({
        where: { id: itemId },
        include: { invoice: { include: { job: true } } },
      });
      if (!found || found.type !== "PART" || found.invoice.status !== "DRAFT") {
        throw new UserError("Only parts on draft invoices can be returned by an admin.");
      }

      if (found.requestId) {
        const partRequest = await tx.partRequest.findUnique({
          where: { id: found.requestId },
        });
        if (partRequest) {
          // Return full quantity back to stock
          await tx.part.update({
            where: { id: partRequest.partId },
            data: { stockQty: { increment: found.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              partId: partRequest.partId,
              userId: actor.id,
              location: Location.WORKSHOP,
              delta: found.quantity,
              reason: `Returned to stock from Job #${found.invoice.job.number} (INV-${String(found.invoice.number).padStart(5, "0")})${reason ? `: ${reason}` : ""}`,
            },
          });
          await tx.partRequest.update({
            where: { id: partRequest.id },
            data: {
              issuedQty: 0,
              status: "REJECTED",
              decisionNote: `Returned to stock by admin: ${reason || "Removed from invoice"}`,
            },
          });
        }
      }

      await tx.invoiceItem.delete({ where: { id: itemId } });
      return found;
    });

    await success(`"${item.description}" removed from the invoice and ${item.quantity} returned to workshop stock.`);
    revalidatePath(`/finance/invoices/${item.invoiceId}`);
    revalidatePath("/finance");
    revalidatePath("/inventory");
    revalidatePath(`/jobs/${item.invoice.jobId}`);
  });
}

export async function issueInvoice(invoiceId: string) {
  return formAction(async () => {
    await assertRole([Role.FINANCE]);
    const issued = await serializable(async tx => {
      const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { job: true, items: true, payments: true } });
      if (!invoice || invoice.status !== "DRAFT") throw new UserError("Invoice is not a draft.");
      if (invoice.job.status !== "COMPLETED") throw new UserError("The supervisor must close the job before the invoice is issued.");
      if (!invoice.items.length) throw new UserError("Add at least one line before issuing the invoice.");
      // Deposits taken against the proforma are already on the invoice.
      const total = invoice.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0);
      const paid = invoice.payments.reduce((sum, payment) => sum + payment.amountCents, 0);
      if (paid > total) throw new UserError("Deposits received are more than the invoice total. Add the missing charges or refund the difference first.");
      const status = paid > 0 && paid === total ? "PAID" : paid > 0 ? "PARTIAL" : "ISSUED";
      await tx.invoice.update({ where: { id: invoiceId }, data: { status, issuedAt: new Date() } });
      if (status === "PAID") await recordCommission(tx, invoiceId);
      return { number: invoice.number, status, total, paid };
    });
    await success(
      issued.status === "PAID"
        ? `${invoiceRef(issued.number)} issued for ${money(issued.total)}. Deposits cover it in full, so it is marked paid.`
        : issued.status === "PARTIAL"
          ? `${invoiceRef(issued.number)} issued for ${money(issued.total)}. Deposit of ${money(issued.paid)} counted; ${money(issued.total - issued.paid)} still due.`
          : `${invoiceRef(issued.number)} issued for ${money(issued.total)}. You can now record payments and share it.`,
    );
    revalidatePath(`/finance/invoices/${invoiceId}`);
    revalidatePath("/finance");
  });
}

export async function recordPayment(invoiceId: string, form: FormData) {
  return formAction(async () => {
    await assertRole([Role.FINANCE]);
    const amountCents = amountFromForm(form.get("amount"));
    if (amountCents <= 0) throw new UserError("Payment must be greater than zero.");
    const method = text(form.get("method"), "Payment method", 50);
    const result = await serializable(async tx => {
      const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true, payments: true } });
      if (!invoice || invoice.status === "DRAFT") throw new UserError("Issue the invoice before recording payment.");
      if (invoice.status === "PAID") throw new UserError("This invoice is already paid.");
      const total = invoice.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0);
      const paid = invoice.payments.reduce((sum, payment) => sum + payment.amountCents, 0);
      if (paid + amountCents > total - invoice.writtenOffCents) throw new UserError("Payment exceeds the balance due.");
      await tx.payment.create({ data: { invoiceId, amountCents, method, reference: String(form.get("reference") || "").trim().slice(0, 100) || null } });
      const fullyPaid = paid + amountCents === total;
      await tx.invoice.update({ where: { id: invoiceId }, data: { status: fullyPaid ? "PAID" : "PARTIAL" } });
      if (fullyPaid) await recordCommission(tx, invoiceId);
      return { fullyPaid, balance: total - paid - amountCents - invoice.writtenOffCents };
    });
    await success(`Payment of ${money(amountCents)} by ${method} recorded. ${result.fullyPaid ? "The invoice is now paid in full." : `Balance still due: ${money(result.balance)}.`}`);
    revalidatePath(`/finance/invoices/${invoiceId}`);
    revalidatePath("/finance");
  });
}

/**
 * Closes an issued invoice without collecting the rest (discount, bad debt, rounding).
 * The unpaid balance is kept as a write-off so balances read zero, and the technician's
 * commission is earned on the invoice's labour lines as if it had been paid in full.
 */
export async function markInvoicePaid(invoiceId: string, form: FormData) {
  return formAction(async () => {
    const actor = await assertRole([Role.FINANCE]);
    const reason = text(form.get("reason"), "Reason", 500);
    const closed = await serializable(async tx => {
      const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true, payments: true } });
      if (!invoice || invoice.status === "DRAFT") throw new UserError("Issue the invoice before marking it paid.");
      if (invoice.status === "PAID") throw new UserError("This invoice is already paid.");
      const total = invoice.items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0);
      const paid = invoice.payments.reduce((sum, payment) => sum + payment.amountCents, 0);
      const balance = total - paid - invoice.writtenOffCents;
      if (balance <= 0) throw new UserError("There is no balance left to settle.");
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { status: "PAID", writtenOffCents: invoice.writtenOffCents + balance, writeOffReason: reason, writtenOffAt: new Date(), writtenOffById: actor.id },
      });
      await recordCommission(tx, invoiceId);
      return { jobId: invoice.jobId, number: invoice.number, balance };
    });
    await success(`${invoiceRef(closed.number)} marked as paid. ${money(closed.balance)} written off.`);
    const jobId = closed.jobId;
    revalidatePath(`/finance/invoices/${invoiceId}`);
    revalidatePath("/finance");
    revalidatePath("/finance/commissions");
    revalidatePath("/dashboard");
    revalidatePath(`/jobs/${jobId}`);
  });
}
