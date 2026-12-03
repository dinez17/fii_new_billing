import { indiaToday, saveDayBookClosing } from "./daybook-balances.js";
import {yearEndCloseRouter} from "./year-end-close.js";
import { completionRouter } from "./completion-workflows.js";
import express from "express";
import helmet from "helmet";
import type { NextFunction, Request, Response } from "express";
import { AppError, createLogger, httpMetrics, mountOps } from "@fii/common";
import { prisma } from "@fii/database";
import { startOutboxRelay } from "@fii/kafka";
import { dayBookRouter, ledgerRouter } from "./daybook.js";
import { reportsRouter } from "./reports.js";
import { gstRouter } from "./gst.js";
import { gstr1FilesRouter } from "./gstr1-files.js";
import { financialControlsRouter } from "./financial-controls.js";
import { exportsRouter } from "./exports.js";

const log = createLogger("accounting-service");

const closingClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
let lastClosingDate = "";
let closingInProgress = false;

async function checkAutomaticDayBookClose(now = new Date()) {
  if (closingInProgress || closingClock.format(now) < "23:55") return;
  const date = indiaToday(now);
  const day = date.toISOString().slice(0, 10);
  if (day === lastClosingDate) return;
  closingInProgress = true;
  try {
    const tenants = await prisma.tenant.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    let failed = false;
    for (const tenant of tenants) {
      try {
        await saveDayBookClosing(tenant.id, null, date, "Automatic Day Book close at 11:55 PM IST", now);
      } catch (error) {
        failed = true;
        log.error({ tenantId: tenant.id, date: day, err: String(error) }, "Automatic Day Book close failed");
      }
    }
    if (!failed) lastClosingDate = day;
  } finally {
    closingInProgress = false;
  }
}

const closingTimer = setInterval(() => {
  void checkAutomaticDayBookClose().catch(error => log.error({ err: String(error) }, "Automatic Day Book close check failed"));
}, 10_000);
closingTimer.unref();

const app = express();
app.use(helmet());
app.use(express.json({ limit: "1mb" }));
app.set("trust proxy", 1);
app.use(httpMetrics("accounting-service"));
app.get("/healthz", (_req, res) => res.json({ ok: true, service: "accounting-service" }));
mountOps(app, {
  name: "accounting-service",
  checks: [{ name: "db", check: async () => { await prisma.$queryRaw`SELECT 1`; } }],
});

app.use("/api/v1/financial-controls", yearEndCloseRouter);
app.use("/api/v1/financial-controls", completionRouter);
app.use("/api/v1/financial-controls", financialControlsRouter);
app.use("/api/v1/day-book", dayBookRouter);
app.use("/api/v1/ledger", ledgerRouter);
app.use("/api/v1/gst", gstr1FilesRouter);
app.use("/api/v1/gst", gstRouter);
// reports + async export live under the same /reports prefix
app.use("/api/v1/reports", exportsRouter);
app.use("/api/v1/reports", reportsRouter);

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  log.error({ err: String(err), path: req.path }, "unhandled error");
  res.status(500).json({ error: { code: "INTERNAL", message: String(err).slice(0, 200) } });
});

const stopRelay = startOutboxRelay();
process.on("SIGINT", () => { stopRelay(); process.exit(0); });

const port = Number(process.env.ACCOUNTING_SERVICE_PORT ?? 8092);
app.listen(port, () => log.info({ port }, "accounting-service listening"));
