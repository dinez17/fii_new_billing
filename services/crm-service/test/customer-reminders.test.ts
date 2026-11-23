import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  preferences: { paymentReminderEmailEnabled: true, paymentReminderWhatsappEnabled: true },
  prisma: { notificationTemplate: { findMany: vi.fn() }, customer: { findFirst: vi.fn() }, setting: { findFirst: vi.fn() }, notificationLog: { upsert: vi.fn(), create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn() }, invoice: { findFirst: vi.fn() } },
}));
vi.mock("@fii/database", () => ({ prisma: mocks.prisma, BUSINESS_DOCUMENT_KINDS: [] }));
vi.mock("@fii/database/dist/customer-reminders.js", () => ({ customerReminders: vi.fn(async () => mocks.preferences) }));
vi.mock("@fii/pdf", () => ({ buildInvoicePdfBuffer: vi.fn(), buildReceiptPdfBuffer: vi.fn(), buildBusinessDocumentPdfBuffer: vi.fn(), businessDocumentRecipient: vi.fn() }));
import { dispatch, deliverNotification } from "../../../workers/notification-worker/src/send.js";
import { deliverWhatsappNotification } from "../../../workers/notification-worker/src/whatsapp.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.preferences = { paymentReminderEmailEnabled: true, paymentReminderWhatsappEnabled: true };
  mocks.prisma.notificationTemplate.findMany.mockResolvedValue(["EMAIL", "WHATSAPP"].map(channel => ({ channel, body: "Due", subject: "Due" })));
  mocks.prisma.customer.findFirst.mockResolvedValue({ phone: "9894477819", whatsappInvoiceEnabled: true });
  mocks.prisma.setting.findFirst.mockResolvedValue({ key: "enabled" });
  mocks.prisma.notificationLog.upsert.mockResolvedValue({ id: "log" });
  mocks.prisma.notificationLog.findUnique.mockResolvedValue({ channel: "EMAIL" });
  mocks.prisma.notificationLog.updateMany.mockResolvedValue({ count: 0 });
});
describe("customer reminder channel controls", () => {
  it.each([[false, false, []], [true, false, ["EMAIL"]], [false, true, ["WHATSAPP"]], [true, true, ["EMAIL", "WHATSAPP"]]])("email %s WhatsApp %s queues only enabled channels", async (email, whatsapp, expected) => {
    mocks.preferences = { paymentReminderEmailEnabled: email as boolean, paymentReminderWhatsappEnabled: whatsapp as boolean };
    await dispatch({ tenantId: "tenant", templateCode: "DUE_REMINDER_OVERDUE", to: { email: "customer@example.test" }, vars: {}, refType: "DUE_REMINDER", refId: "invoice", whatsappCustomerId: "customer", whatsappInvoiceId: "invoice", dedupeKey: "occurrence" });
    expect(mocks.prisma.notificationLog.upsert.mock.calls.map(([args]) => args.create.channel)).toEqual(expected);
  });
  it("does not apply reminder opt-outs to manual invoice sending", async () => {
    mocks.preferences = { paymentReminderEmailEnabled: false, paymentReminderWhatsappEnabled: false };
    await dispatch({ tenantId: "tenant", templateCode: "INVOICE_CREATED", to: { email: "customer@example.test" }, vars: {}, refType: "INVOICE", refId: "invoice", dedupeKey: "manual" });
    expect(mocks.prisma.notificationLog.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.notificationLog.upsert.mock.calls[0][0].create.channel).toBe("EMAIL");
  });
  it("stops an email reminder already queued before opt-out", async () => {
    mocks.preferences.paymentReminderEmailEnabled = false;
    mocks.prisma.notificationLog.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.notificationLog.findUniqueOrThrow.mockResolvedValue({ id: "log", channel: "EMAIL", tenantId: "tenant", refId: "invoice", refType: "DUE_REMINDER" });
    mocks.prisma.invoice.findFirst.mockResolvedValue({ customerId: "customer" });
    const sender = vi.fn();
    await deliverNotification("log", undefined, sender);
    expect(sender).not.toHaveBeenCalled();
    expect(mocks.prisma.notificationLog.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ attempts: 5, nextAttemptAt: null, error: expect.stringContaining("disabled") }) }));
  });
  it("stops a queued WhatsApp reminder before contacting the provider", async () => {
    mocks.preferences.paymentReminderWhatsappEnabled = false;
    mocks.prisma.notificationLog.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.notificationLog.findUniqueOrThrow.mockResolvedValue({ id: "log", tenantId: "tenant", refId: "invoice", refType: "WHATSAPP_DUE" });
    mocks.prisma.invoice.findFirst.mockResolvedValue({ customerId: "customer", grandTotal: { minus: () => ({ minus: () => ({ lte: () => false }) }) } });
    const factory = vi.fn();
    await deliverWhatsappNotification("log", factory);
    expect(factory).not.toHaveBeenCalled();
    expect(mocks.prisma.notificationLog.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ nextAttemptAt: null, error: expect.stringContaining("disabled") }) }));
  });
});
