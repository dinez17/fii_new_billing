import { expect, it, vi } from "vitest";
import { parseCustomerReminders, saveCustomerReminders, customerReminders } from "../src/customer-reminders.js";
it("preserves existing reminder behaviour when no preference was saved", () => {
  expect(parseCustomerReminders()).toEqual({ paymentReminderEmailEnabled: true, paymentReminderWhatsappEnabled: true });
});
it("persists independent channels under the tenant and customer and preserves omitted flags", async () => {
  const setting = { findUnique: vi.fn().mockResolvedValue({ value: JSON.stringify({ paymentReminderEmailEnabled: false, paymentReminderWhatsappEnabled: true }) }), upsert: vi.fn() };
  const db = { setting } as unknown as Parameters<typeof saveCustomerReminders>[0];
  expect(await saveCustomerReminders(db, "tenant-a", "customer-a", { paymentReminderWhatsappEnabled: false })).toEqual({ paymentReminderEmailEnabled: false, paymentReminderWhatsappEnabled: false });
  expect(setting.upsert.mock.calls[0][0]).toMatchObject({ where: { tenantId_group_key: { tenantId: "tenant-a", group: "CUSTOMER_PAYMENT_REMINDERS", key: "customer-a" } }, update: { value: JSON.stringify({ paymentReminderEmailEnabled: false, paymentReminderWhatsappEnabled: false }) } });
  await customerReminders("tenant-b", "customer-a", db);
  expect(setting.findUnique).toHaveBeenLastCalledWith({ where: { tenantId_group_key: { tenantId: "tenant-b", group: "CUSTOMER_PAYMENT_REMINDERS", key: "customer-a" } } });
});
