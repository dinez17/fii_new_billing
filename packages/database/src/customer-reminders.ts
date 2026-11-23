import { prisma } from "./client.js";
import type { Prisma } from "@prisma/client";

export const CUSTOMER_REMINDER_GROUP = "CUSTOMER_PAYMENT_REMINDERS";
export interface CustomerReminders { paymentReminderEmailEnabled: boolean; paymentReminderWhatsappEnabled: boolean }
export function parseCustomerReminders(value?: string | null): CustomerReminders {
  const defaults = { paymentReminderEmailEnabled: true, paymentReminderWhatsappEnabled: true };
  if (!value) return defaults;
  const stored = JSON.parse(value) as Partial<CustomerReminders>;
  return { paymentReminderEmailEnabled: stored.paymentReminderEmailEnabled !== false, paymentReminderWhatsappEnabled: stored.paymentReminderWhatsappEnabled !== false };
}
export async function customerReminders(tenantId: string, customerId: string, db: Pick<Prisma.TransactionClient, "setting"> = prisma): Promise<CustomerReminders> {
  const row = await db.setting.findUnique({ where: { tenantId_group_key: { tenantId, group: CUSTOMER_REMINDER_GROUP, key: customerId } } });
  return parseCustomerReminders(row?.value);
}
export async function saveCustomerReminders(db: Pick<Prisma.TransactionClient, "setting">, tenantId: string, customerId: string, input: Partial<CustomerReminders>): Promise<CustomerReminders> {
  const current = await customerReminders(tenantId, customerId, db);
  const value = { paymentReminderEmailEnabled: input.paymentReminderEmailEnabled ?? current.paymentReminderEmailEnabled, paymentReminderWhatsappEnabled: input.paymentReminderWhatsappEnabled ?? current.paymentReminderWhatsappEnabled };
  await db.setting.upsert({ where: { tenantId_group_key: { tenantId, group: CUSTOMER_REMINDER_GROUP, key: customerId } }, create: { tenantId, group: CUSTOMER_REMINDER_GROUP, key: customerId, value: JSON.stringify(value) }, update: { value: JSON.stringify(value) } });
  return value;
}
