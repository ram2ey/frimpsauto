"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { Role } from "@/generated/prisma/client";
import { formAction, serializable, success } from "@/lib/action";
import { assertRole } from "@/lib/auth";
import { UserError } from "@/lib/errors";
import { db } from "@/lib/db";
import { money, plural, text } from "@/lib/format";
import { recordCommission } from "@/lib/commission";

/** Pay rates are the owner's call, so only admins can set them. A blank rate means no commission. */
export async function setCommissionRate(technicianId: string, form: FormData) {
  return formAction(async () => {
    await assertRole([Role.ADMIN]);
    const raw = String(form.get("rate") ?? "").trim();
    let commissionBps: number | null = null;
    if (raw) {
      if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) throw new UserError("Enter a percentage such as 20 or 12.5.");
      commissionBps = Math.round(Number(raw) * 100);
      if (commissionBps > 10000) throw new UserError("The rate cannot be more than 100%.");
    }
    const technician = await db.user.findUnique({ where: { id: technicianId } });
    if (!technician || technician.role !== Role.TECHNICIAN) throw new UserError("Only technicians earn commission.");
    await db.user.update({ where: { id: technicianId }, data: { commissionBps } });
    await success(
      commissionBps == null
        ? `${technician.name} no longer earns commission.`
        : `${technician.name} now earns ${commissionBps / 100}% of labour on invoices paid in full from now on.`,
    );
    revalidatePath("/finance/commissions");
  });
}

export async function recordCommissionPayout(technicianId: string, form: FormData) {
  return formAction(async () => {
    const actor = await assertRole([Role.FINANCE]);
    const ids = [...new Set(form.getAll("commissionId").map(String))];
    if (!ids.length) throw new UserError("Tick at least one job to pay.");
    const method = text(form.get("method"), "Payment method", 50);
    const reference = String(form.get("reference") || "").trim().slice(0, 100) || null;
    const note = String(form.get("note") || "").trim().slice(0, 500) || null;
    const payout = await serializable(async tx => {
      const commissions = await tx.commission.findMany({ where: { id: { in: ids }, technicianId, payoutId: null } });
      if (commissions.length !== ids.length) throw new UserError("Some of these commissions were already paid. Refresh the page and try again.");
      const amountCents = commissions.reduce((sum, commission) => sum + commission.amountCents, 0);
      const created = await tx.commissionPayout.create({ data: { technicianId, amountCents, method, reference, note, paidById: actor.id } });
      await tx.commission.updateMany({ where: { id: { in: ids }, payoutId: null }, data: { payoutId: created.id } });
      return { ...created, count: commissions.length };
    });
    await success(`Paid ${money(payout.amountCents)} to the technician by ${method} for ${plural(payout.count, "job")}.`);
    revalidatePath("/finance/commissions");
    revalidatePath("/dashboard");
    redirect(`/finance/commissions/payouts/${payout.id}`);
  });
}

/**
 * Commission is normally fixed the moment an invoice is paid in full. Invoices paid while the
 * technician had no rate (or before commissions existed) were skipped; this adds them at the
 * technician's current rate. Invoices that still can't earn (no technician, no labour, no rate) are left alone.
 */
export async function addMissedCommissions() {
  return formAction(async () => {
    await assertRole([Role.FINANCE]);
    const missed = await db.invoice.findMany({ where: { status: "PAID", commission: null }, select: { id: true } });
    for (const invoice of missed) await serializable(tx => recordCommission(tx, invoice.id));
    const added = await db.commission.findMany({ where: { invoiceId: { in: missed.map(invoice => invoice.id) } }, select: { amountCents: true } });
    await success(
      added.length
        ? `Added ${plural(added.length, "missed commission")} worth ${money(added.reduce((sum, row) => sum + row.amountCents, 0))}.`
        : "No commissions could be added. Check the reasons in the list.",
    );
    revalidatePath("/finance/commissions");
    revalidatePath("/finance");
    revalidatePath("/dashboard");
  });
}
