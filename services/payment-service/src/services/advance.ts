import { Prisma, prisma } from "@fii/database";
import { badRequest, notFound } from "@fii/common";
import { TOPICS, makeEnvelope, writeOutbox } from "@fii/kafka";
import { z } from "zod";

const openStatuses = ["UNPAID", "PARTIAL"] as const;
const invoiceBalance = (invoice: { grandTotal: Prisma.Decimal; amountPaid: Prisma.Decimal; creditedAmount: Prisma.Decimal }) =>
  invoice.grandTotal.minus(invoice.amountPaid).minus(invoice.creditedAmount);

export async function listAdvances(tenantId: string, customerId: string) {
  const [payments, invoices] = await Promise.all([
    prisma.payment.findMany({
      where: { tenantId, customerId, status: "SUCCESS", receipt: { isNot: null }, amount: { gt: 0 } },
      select: { id: true, amount: true, paymentDate: true, receipt: { select: { receiptNumber: true } }, allocations: { select: { amount: true } } },
      orderBy: [{ paymentDate: "asc" }, { id: "asc" }],
    }),
    prisma.invoice.findMany({
      where: { tenantId, customerId, status: { in: [...openStatuses] } },
      select: { id: true, invoiceNumber: true, invoiceDate: true, grandTotal: true, amountPaid: true, creditedAmount: true },
      orderBy: [{ invoiceDate: "asc" }, { invoiceNumber: "asc" }],
    }),
  ]);
  return {
    advances: payments.flatMap(payment => {
      const available = payment.allocations.reduce((left, row) => left.minus(row.amount), payment.amount);
      return available.gt(0) ? [{ id: payment.id, receiptNumber: payment.receipt!.receiptNumber, paymentDate: payment.paymentDate, available: available.toFixed(2) }] : [];
    }),
    invoices: invoices.flatMap(invoice => {
      const balance = invoiceBalance(invoice);
      return balance.gt(0) ? [{ id: invoice.id, invoiceNumber: invoice.invoiceNumber, invoiceDate: invoice.invoiceDate, balance: balance.toFixed(2) }] : [];
    }),
  };
}

export const advanceBody = z.object({
  requestId: z.string().uuid(),
  allocations: z.array(z.object({ invoiceId: z.string().min(1).max(80), amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).refine(value => Number(value) > 0) })).min(1).max(100),
});

export async function applyAdvance(tenantId: string, actorId: string, paymentId: string, input: z.infer<typeof advanceBody>) {
  const ids = input.allocations.map(row => row.invoiceId);
  if (new Set(ids).size !== ids.length) throw badRequest("Select each invoice only once");

  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE "tenantId" = ${tenantId} AND id = ${paymentId} FOR UPDATE`;
    const payment = await tx.payment.findFirst({ where: { tenantId, id: paymentId }, include: { receipt: true, allocations: true } });
    if (!payment || !payment.receipt) throw notFound("Receipt");
    const action = "PAYMENT_ADVANCE_APPLIED";
    const previous = await tx.auditLog.findFirst({ where: { tenantId, action, entityId: paymentId, after: { path: ["requestId"], equals: input.requestId } } });
    if (previous) return previous.after;
    if (payment.status !== "SUCCESS") throw badRequest("Only successful receipts can be applied");

    const available = payment.allocations.reduce((left, row) => left.minus(row.amount), payment.amount);
    const applied = input.allocations.reduce((sum, row) => sum.add(row.amount), new Prisma.Decimal(0));
    if (applied.gt(available)) throw badRequest("Allocation exceeds the remaining advance");

    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId" = ${tenantId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const invoices = await tx.invoice.findMany({ where: { id: { in: ids }, tenantId, customerId: payment.customerId, status: { in: [...openStatuses] } } });
    const byId = new Map(invoices.map(invoice => [invoice.id, invoice]));
    for (const row of input.allocations) {
      const invoice = byId.get(row.invoiceId);
      if (!invoice) throw badRequest("An invoice is no longer outstanding for this customer");
      const amount = new Prisma.Decimal(row.amount);
      const balance = invoiceBalance(invoice);
      if (amount.gt(balance)) throw badRequest(`Allocation exceeds the balance on ${invoice.invoiceNumber}`);

      await tx.paymentAllocation.upsert({
        where: { paymentId_invoiceId: { paymentId, invoiceId: invoice.id } },
        create: { paymentId, invoiceId: invoice.id, amount },
        update: { amount: { increment: amount } },
      });
      const fullyPaid = amount.eq(balance);
      await tx.invoice.update({ where: { id: invoice.id }, data: { amountPaid: { increment: amount }, status: fullyPaid ? "PAID" : "PARTIAL" } });
      if (fullyPaid) {
        await writeOutbox(tx, tenantId, TOPICS.INVOICE_PAID, makeEnvelope(tenantId, {
          invoiceNumber: invoice.invoiceNumber, customerId: payment.customerId, paymentId,
        }, { actorUserId: actorId }));
      }
    }

    const result = { requestId: input.requestId, receiptNumber: payment.receipt.receiptNumber, applied: applied.toFixed(2), remaining: available.minus(applied).toFixed(2), allocations: input.allocations };
    await tx.auditLog.create({ data: { tenantId, userId: actorId, action, entity: "Payment", entityId: paymentId, after: result } });
    return result;
  });
}
