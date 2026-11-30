import Link from "next/link";
import { ArrowUpRight, Plus, ArrowRight, Wrench } from "lucide-react";
import { Role } from "@/generated/prisma/client";
import { requireUser } from "@/lib/auth";
import { invoiceTotals } from "@/lib/finance-stats";
import { commissionFor, ratePercent } from "@/lib/commission";
import { db } from "@/lib/db";
import { date, money } from "@/lib/format";
import { VehicleAvatar } from "@/components/vehicle-avatar";

const statuses = [
  { value: "OPEN", label: "Open", color: "#78b1d8" },
  { value: "IN_PROGRESS", label: "In progress", color: "#0860a0" },
  { value: "WAITING_PARTS", label: "Waiting for parts", color: "#ac792d" },
  { value: "COMPLETED", label: "Completed", color: "#32735a" },
] as const;

const jobNumber = (number: number) => `#${String(number).padStart(5, "0")}`;
const laborOf = (items: { quantity: number; unitCents: number }[]) => items.reduce((sum, item) => sum + item.quantity * item.unitCents, 0);

async function technicianEarnings(technicianId: string, rateBps: number | null) {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [owed, month, paid, recent, unpaid] = await Promise.all([
    db.commission.aggregate({ where: { technicianId, payoutId: null }, _sum: { amountCents: true } }),
    db.commission.aggregate({ where: { technicianId, earnedAt: { gte: monthStart } }, _sum: { amountCents: true } }),
    db.commissionPayout.aggregate({ where: { technicianId }, _sum: { amountCents: true } }),
    db.commission.findMany({
      where: { technicianId },
      select: { id: true, amountCents: true, earnedAt: true, payoutId: true, invoice: { select: { jobId: true, job: { select: { number: true } } } }, payout: { select: { paidAt: true } } },
      orderBy: { earnedAt: "desc" },
      take: 5,
    }),
    // Finished jobs that haven't earned commission yet.
    db.job.findMany({
      where: { technicianId, status: "COMPLETED", OR: [{ invoice: null }, { invoice: { status: { not: "PAID" } } }] },
      select: { invoice: { select: { status: true, items: { where: { type: "LABOR" }, select: { quantity: true, unitCents: true } } } } },
    }),
  ]);
  // Draft or missing invoice: finance hasn't billed the customer yet. Issued/part-paid: waiting on the customer.
  const notInvoiced = unpaid.filter(job => !job.invoice || job.invoice.status === "DRAFT").length;
  const awaiting = unpaid.filter(job => job.invoice && job.invoice.status !== "DRAFT");
  const awaitingLabor = awaiting.reduce((sum, job) => sum + laborOf(job.invoice?.items ?? []), 0);
  return {
    rateBps,
    notInvoiced,
    awaitingJobs: awaiting.length,
    awaitingCents: rateBps ? commissionFor(awaitingLabor, rateBps) : 0,
    owedCents: owed._sum.amountCents ?? 0,
    monthCents: month._sum.amountCents ?? 0,
    paidCents: paid._sum.amountCents ?? 0,
    recent,
  };
}

/** Technicians get a focused page: their pay first, then the cars they are working on. No customer charges. */
async function TechnicianDashboard({ user }: { user: { id: string; name: string; commissionBps: number | null } }) {
  const [earnings, active, waitingParts, completedCount] = await Promise.all([
    technicianEarnings(user.id, user.commissionBps),
    db.job.findMany({
      where: { technicianId: user.id, status: { in: ["OPEN", "IN_PROGRESS"] } },
      include: { vehicle: { include: { model: true } }, customer: { select: { name: true } } },
      orderBy: [{ createdAt: "desc" }, { number: "desc" }],
      take: 20,
    }),
    db.job.findMany({
      where: { technicianId: user.id, status: "WAITING_PARTS" },
      include: {
        vehicle: { include: { model: true } },
        customer: { select: { name: true } },
        partRequests: { where: { status: "REQUESTED" }, select: { id: true } },
      },
      orderBy: [{ createdAt: "desc" }, { number: "desc" }],
      take: 20,
    }),
    db.job.count({ where: { technicianId: user.id, status: "COMPLETED" } }),
  ]);

  const vehicleCell = (job: (typeof active)[number]) => (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <VehicleAvatar vehicle={job.vehicle} size={32} />
      <div>
        <span className="table-primary">
          {job.vehicle.year} {job.vehicle.model?.name || job.vehicle.customModel}
        </span>
        <small>
          {job.vehicle.plate || "No plate"} · {job.customer.name}
        </small>
      </div>
    </div>
  );

  return (
    <main className="content dashboard">
      <div className="page-head dashboard-heading">
        <div>
          <h1>Hello, {user.name.split(/\s+/)[0]}</h1>
        </div>
        <div className="actions">
          <Link className="btn btn-secondary" href="/jobs">
            All my jobs <ArrowUpRight size={16} aria-hidden="true" />
          </Link>
        </div>
      </div>

      <section className="card mb" aria-labelledby="earnings-heading">
        <div className="section-title">
          <div>
            <h2 id="earnings-heading">My earnings</h2>
            <p className="subtitle" style={{ fontSize: "0.78rem", marginTop: 2 }}>
              {earnings.rateBps
                ? `You earn ${ratePercent(earnings.rateBps)} of the labour on your jobs once the customer has paid in full.`
                : "Your commission rate has not been set yet. Ask the admin."}
            </p>
          </div>
        </div>
        <div className="grid three mb">
          <div className="stat">
            <div className="label">Owed to you</div>
            <div className="value">{money(earnings.owedCents)}</div>
          </div>
          <div className="stat">
            <div className="label">Earned this month</div>
            <div className="value">{money(earnings.monthCents)}</div>
          </div>
          <div className="stat">
            <div className="label">Paid to you (all time)</div>
            <div className="value">{money(earnings.paidCents)}</div>
          </div>
        </div>
        {earnings.awaitingJobs > 0 && (
          <div className="notice">
            <strong>Waiting for the customer to pay:</strong> {earnings.awaitingJobs} {earnings.awaitingJobs === 1 ? "job" : "jobs"}
            {earnings.awaitingCents > 0 && <>, about {money(earnings.awaitingCents)} for you</>}.
          </div>
        )}
        {earnings.notInvoiced > 0 && (
          <div className="notice">
            <strong>Not invoiced yet:</strong> {earnings.notInvoiced} completed {earnings.notInvoiced === 1 ? "job" : "jobs"}. Finance still has to bill the customer.
          </div>
        )}
        {earnings.recent.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">Earned</th>
                  <th scope="col" className="number">Your share</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {earnings.recent.map(commission => (
                  <tr key={commission.id}>
                    <td>
                      <Link className="job-number" href={`/jobs/${commission.invoice.jobId}`}>
                        {jobNumber(commission.invoice.job.number)}
                      </Link>
                    </td>
                    <td className="date-cell">{date(commission.earnedAt)}</td>
                    <td className="number" style={{ fontWeight: 600 }}>{money(commission.amountCents)}</td>
                    <td>
                      <span className={`pill ${commission.payoutId ? "paid" : "partial"}`}>
                        {commission.payoutId ? `paid ${date(commission.payout?.paidAt)}` : "owed"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty" style={{ padding: "16px 0" }}>Your earnings will appear here once customers pay for your jobs.</div>
        )}
      </section>

      <section className="card mb" aria-labelledby="active-heading">
        <div className="section-title">
          <h2 id="active-heading">Working on now ({active.length})</h2>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Job</th>
                <th scope="col">Vehicle</th>
                <th scope="col">Status</th>
                <th scope="col">Opened</th>
              </tr>
            </thead>
            <tbody>
              {active.map(job => (
                <tr key={job.id}>
                  <td>
                    <Link className="job-number" href={`/jobs/${job.id}`}>{jobNumber(job.number)}</Link>
                  </td>
                  <td>{vehicleCell(job)}</td>
                  <td>
                    <span className={`pill ${job.status.toLowerCase()}`}>{job.status.replaceAll("_", " ").toLowerCase()}</span>
                  </td>
                  <td className="date-cell">{date(job.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!active.length && <div className="empty">No open jobs assigned to you right now.</div>}
        </div>
      </section>

      {!!waitingParts.length && (
        <section className="card mb" aria-labelledby="parts-heading">
          <div className="section-title">
            <h2 id="parts-heading">Waiting for parts ({waitingParts.length})</h2>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">Vehicle</th>
                  <th scope="col">Parts still pending</th>
                </tr>
              </thead>
              <tbody>
                {waitingParts.map(job => (
                  <tr key={job.id}>
                    <td>
                      <Link className="job-number" href={`/jobs/${job.id}?tab=parts`}>{jobNumber(job.number)}</Link>
                    </td>
                    <td>{vehicleCell(job)}</td>
                    <td>{job.partRequests.length || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <p className="muted" style={{ fontSize: "0.85rem" }}>
        <Link className="text-link" href="/jobs?status=COMPLETED">Completed jobs ({completedCount})</Link>
      </p>
    </main>
  );
}

export default async function Dashboard() {
  const user = await requireUser();
  if (user.role === Role.TECHNICIAN) return <TechnicianDashboard user={user} />;
  const canCreate = user.role === Role.SUPERVISOR || user.role === Role.ADMIN;
  const financial = user.role === Role.FINANCE || user.role === Role.ADMIN;
  const jobWhere = {};
  const [jobs, groupedJobs, customers, requests, invoices] = await Promise.all([
    db.job.findMany({
      where: jobWhere,
      include: { customer: true, vehicle: { include: { model: true } }, technician: true },
      orderBy: [{ createdAt: "desc" }, { number: "desc" }],
      take: 10,
    }),
    db.job.groupBy({ by: ["status"], where: jobWhere, _count: { _all: true } }),
    db.customer.count(),
    db.partRequest.count({ where: { status: "REQUESTED" } }),
    financial ? invoiceTotals() : Promise.resolve(null),
  ]);

  const workload = statuses.map(status => ({
    ...status,
    count: groupedJobs.find(group => group.status === status.value)?._count._all || 0,
  }));
  const total = workload.reduce((sum, status) => sum + status.count, 0);
  const active = workload[0].count + workload[1].count;
  const waiting = workload[2].count;
  const outstanding = invoices?.outstandingCents ?? 0;

  return (
    <main className="content dashboard">
      <div className="page-head dashboard-heading">
        <div>
          <h1>Overview</h1>
        </div>
        <div className="actions">
          <Link className="btn btn-secondary" href="/jobs">
            Job orders <ArrowUpRight size={16} aria-hidden="true" />
          </Link>
          {canCreate && (
            <Link className="btn btn-primary" href="/jobs/new">
              <Plus size={16} aria-hidden="true" /> New job
            </Link>
          )}
        </div>
      </div>

      <section className="metrics-strip" aria-label="Workshop summary">
        <div className="stat">
          <div className="label">Active jobs</div>
          <div className="value">{active}</div>
        </div>
        <div className="stat">
          <div className="label">Waiting for parts</div>
          <div className="value">{waiting}</div>
        </div>
        <div className="stat">
          <div className="label">Customers</div>
          <div className="value">{customers}</div>
        </div>
        <div className="stat">
          <div className="label">{financial ? "Outstanding" : "Part requests"}</div>
          <div className="value money-value">{financial ? money(outstanding) : requests}</div>
        </div>
      </section>

      <div className="dashboard-lower">
        <section className="card recent-jobs">
          <div className="section-title">
            <div>
              <h2>Recent job orders</h2>
            </div>
            <Link className="btn btn-secondary btn-small" href="/jobs">
              View all <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">Customer / Vehicle</th>
                  <th scope="col">Technician</th>
                  <th scope="col">Status</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map(job => (
                  <tr key={job.id}>
                    <td>
                      <Link className="job-number" href={`/jobs/${job.id}`}>
                        #{String(job.number).padStart(5, "0")}
                      </Link>
                    </td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <VehicleAvatar vehicle={job.vehicle} size={32} />
                        <div>
                          <span className="table-primary">{job.customer.name}</span>
                          <small>
                            {job.vehicle.year} {job.vehicle.model?.name || job.vehicle.customModel}
                            {job.vehicle.plate ? ` · ${job.vehicle.plate}` : ""}
                          </small>
                        </div>
                      </div>
                    </td>
                    <td>{job.technician?.name || <span className="muted">Unassigned</span>}</td>
                    <td>
                      <span className={`pill ${job.status.toLowerCase()}`}>
                        {job.status.replaceAll("_", " ").toLowerCase()}
                      </span>
                    </td>
                    <td className="date-cell">{date(job.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!jobs.length && (
              <div className="empty">
                Your recent job orders will appear here.
              </div>
            )}
          </div>
        </section>

        <section className="card workload">
          <div className="section-title">
            <h2>Job status</h2>
            <span className="round-icon">
              <Wrench size={15} strokeWidth={1.5} aria-hidden="true" />
            </span>
          </div>

          <div className="workload-summary">
            <div className="workload-total">
              <span>Total workshop jobs</span>
              <strong>{total}</strong>
            </div>
            <div className="workload-bar" aria-hidden="true">
              {workload.map(status =>
                total > 0 && status.count > 0 ? (
                  <span
                    key={status.value}
                    style={{ width: `${(status.count / total) * 100}%`, background: status.color }}
                    title={`${status.label}: ${status.count}`}
                  />
                ) : null
              )}
            </div>
          </div>

          <ul className="workload-legend">
            {workload.map(status => (
              <li key={status.value}>
                <Link href={`/jobs?status=${status.value}`}>
                  <span className="legend-dot" style={{ background: status.color }} aria-hidden="true" />
                  <span>{status.label}</span>
                  <strong>{status.count}</strong>
                  <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
