import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { reminderDateKey, isOutstandingReminderDay, outstandingReminderVars, OUTSTANDING_REMINDER_BODY } from "../src/outstanding-reminders.js";
describe("customer outstanding reminder calendar", () => {
  it("uses Indian calendar dates even when the UTC day differs", () => {
    expect(reminderDateKey(new Date("2026-11-19T20:00:00Z"))).toBe("2026-11-20");
    expect(reminderDateKey(new Date("2026-12-24T20:00:00Z"))).toBe("2026-12-25");
  });
  it("allows exactly the 20th and 25th every month", () => {
    for (let day = 1; day <= 30; day++) expect(isOutstandingReminderDay(`2026-11-${String(day).padStart(2,"0")}`)).toBe([20,25].includes(day));
    expect(isOutstandingReminderDay("2027-01-20")).toBe(true);
  });
  it("renders one total without invoice numbers or individual due dates", () => {
    const vars = outstandingReminderVars({ tenantId: "tenant", customerId: "customer", customerName: "SAROJ", outstanding: new Prisma.Decimal("4720") }, "2026-11-25");
    expect(vars).toEqual({ customerName: "SAROJ", amount: "4720.00", totalOutstanding: "4720.00", asOfDate: "25/11/2026" });
    expect(OUTSTANDING_REMINDER_BODY).not.toContain("invoiceNumber");
    expect(OUTSTANDING_REMINDER_BODY).not.toContain("dueDate");
  });
});
