import { Prisma } from "@prisma/client";
import { prisma } from "./client.js";

export function reminderDateKey(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const value = (type: string) => parts.find(part => part.type === type)!.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}
export function isOutstandingReminderDay(date: string): boolean {
  return /^\d{4}-\d{2}-(20|25)$/.test(date);
}
export interface OutstandingReminder { tenantId: string; customerId: string; customerName: string; outstanding: Prisma.Decimal }
/** Opening + unpaid invoices - unallocated cash. Imported history contributes to
 * the balance but cannot alone start a reminder campaign. */
export async function outstandingReminders(tenantIds: string[], date: string, customerId?: string): Promise<OutstandingReminder[]> {
  if (!tenantIds.length || !isOutstandingReminderDay(date)) return [];
  return prisma.$queryRaw<OutstandingReminder[]>`
    SELECT c."tenantId", c.id AS "customerId", c.name AS "customerName",
      c."openingBalance" + COALESCE(i.due, 0) - COALESCE(u.credit, 0) AS outstanding
    FROM "Customer" c
    JOIN "Tenant" t ON t.id = c."tenantId" AND t."isActive" = true
    LEFT JOIN (
      SELECT "tenantId", "customerId", SUM(GREATEST("grandTotal" - "amountPaid" - "creditedAmount", 0)) AS due,
        BOOL_OR("dueDate"::date < ${date}::date AND "grandTotal" - "amountPaid" - "creditedAmount" > 0
          AND NOT EXISTS (SELECT 1 FROM "LegacyRecord" h WHERE h."tenantId" = inv."tenantId" AND h."targetId" = inv.id AND h."targetModel" = 'invoice' AND h.status = 'IMPORTED')) AS overdue
      FROM "Invoice" inv WHERE "tenantId" IN (${Prisma.join(tenantIds)}) AND status NOT IN ('CANCELLED', 'DRAFT')
      GROUP BY "tenantId", "customerId"
    ) i ON i."tenantId" = c."tenantId" AND i."customerId" = c.id
    LEFT JOIN (
      SELECT pay."tenantId", pay."customerId", SUM(pay.amount - COALESCE(a.allocated, 0)) AS credit
      FROM "Payment" pay
      LEFT JOIN (SELECT "paymentId", SUM(amount) AS allocated FROM "PaymentAllocation" GROUP BY "paymentId") a ON a."paymentId" = pay.id
      WHERE pay."tenantId" IN (${Prisma.join(tenantIds)}) AND pay.status = 'SUCCESS'
      GROUP BY pay."tenantId", pay."customerId"
    ) u ON u."tenantId" = c."tenantId" AND u."customerId" = c.id
    WHERE c."tenantId" IN (${Prisma.join(tenantIds)}) AND c."isActive" = true
      ${customerId ? Prisma.sql`AND c.id = ${customerId}` : Prisma.empty}
      AND (COALESCE(i.overdue, false) OR c."openingBalance" > 0)
      AND c."openingBalance" + COALESCE(i.due, 0) - COALESCE(u.credit, 0) > 0
    ORDER BY c."tenantId", c.id`;
}
export function outstandingReminderVars(row: OutstandingReminder, date: string): Record<string, string> {
  return { customerName: row.customerName, amount: row.outstanding.toFixed(2), totalOutstanding: row.outstanding.toFixed(2), asOfDate: date.split("-").reverse().join("/") };
}
export const OUTSTANDING_REMINDER_SUBJECT = "Payment reminder: total outstanding ₹{{amount}}";
export const OUTSTANDING_REMINDER_BODY = "Dear {{customerName}},\n\nYour total outstanding balance as of {{asOfDate}} is ₹{{amount}}.\nPlease arrange payment at your earliest convenience. If you have already paid, please share the payment details so we can update your account.\n\nThank you.";
