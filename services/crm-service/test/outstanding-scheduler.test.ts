import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ publish: vi.fn(), balances: vi.fn(), preferences: vi.fn() }));
vi.mock("node-cron", () => ({ default: { schedule: vi.fn() } }));
vi.mock("@fii/database", () => ({ prisma: { tenant: { findMany: vi.fn(async () => [{ id: "tenant" }]) } }, applySubscriberSchedules: vi.fn() }));
vi.mock("@fii/common", () => ({ createLogger: () => ({ info: vi.fn(), error: vi.fn() }), runPgDump: vi.fn(), startOpsServer: () => vi.fn() }));
vi.mock("@fii/database/dist/customer-reminders.js", () => ({ customerReminders: mocks.preferences }));
vi.mock("@fii/database/dist/outstanding-reminders.js", async () => {
 const real = await vi.importActual<typeof import("../../../packages/database/src/outstanding-reminders.js")>("../../../packages/database/src/outstanding-reminders.js");
 return { ...real, outstandingReminders: mocks.balances };
});
import { dueReminders } from "../../../workers/scheduler/src/index.js";
beforeEach(() => {
 vi.clearAllMocks();
 mocks.balances.mockResolvedValue([{ tenantId: "tenant", customerId: "customer", customerName: "SAROJ", outstanding: { toFixed: () => "4720.00" } }]);
 mocks.preferences.mockResolvedValue({ paymentReminderEmailEnabled: true, paymentReminderWhatsappEnabled: true });
});
it.each(["2026-11-19", "2026-11-21", "2026-11-26", "2026-12-01"])("does not queue reminders on %s", async date => {
 await dueReminders(new Date(date + "T03:30:00Z"), mocks.publish); expect(mocks.publish).not.toHaveBeenCalled();expect(mocks.balances).not.toHaveBeenCalled();
});
it.each(["2026-11-20", "2026-11-25", "2026-12-20"])("queues one customer total on %s", async date => {
 await dueReminders(new Date(date + "T03:30:00Z"), mocks.publish);
 expect(mocks.publish).toHaveBeenCalledTimes(1);
 expect(mocks.publish.mock.calls[0][2].payload).toMatchObject({ customerId: "customer", reminderDate: date, vars: { amount: "4720.00" } });
 expect(mocks.publish.mock.calls[0][2].payload).not.toHaveProperty("invoiceId");
});
it("respects customers who disabled both channels", async () => {
 mocks.preferences.mockResolvedValue({ paymentReminderEmailEnabled: false, paymentReminderWhatsappEnabled: false });
 await dueReminders(new Date("2026-11-20T03:30:00Z"), mocks.publish);expect(mocks.publish).not.toHaveBeenCalled();
});
