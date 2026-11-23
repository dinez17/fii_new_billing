import { CUSTOMER_REMINDER_GROUP, customerReminders, parseCustomerReminders, saveCustomerReminders } from "@fii/database/dist/customer-reminders.js";
import bcrypt from "bcryptjs";
import { Prisma, allocateNumber, forTenant, prisma, rankParties, type PartyListQuery } from "@fii/database";
import { badRequest, normalizeWhatsappPhone, conflict, isValidGstin, notFound } from "@fii/common";
import type { z } from "zod";
import type { customerBody } from "../validators.js";

type CustomerInput = z.infer<typeof customerBody>;

export function validateGst(input: Pick<CustomerInput, "gstin" | "gstTreatment" | "stateCode">): void {
  if (input.gstTreatment === "B2B" && !input.gstin) {
    throw badRequest("B2B customers require a GSTIN");
  }
  if (input.gstin && !isValidGstin(input.gstin, input.stateCode)) {
    throw badRequest("Invalid GSTIN (or state-code mismatch)");
  }
}

export async function listCustomers(
  tenantId: string,
  q: PartyListQuery,
) {
  const balancesAccepted = await prisma.setting.findUnique({where:{tenantId_group_key:{tenantId,group:"LEGACY_IMPORT",key:"acceptedBalances"}}});
  const ranked = await rankParties(tenantId, "CUSTOMER", q);
  const items = await prisma.customer.findMany({
      where: { tenantId, id: { in: ranked.items.map((item) => item.id) } },
      include: { _count: { select: { subscribers: { where: { status: { not: "TERMINATED" } } } } }, portalUser: { select: { id: true, status: true } } },
  });
  const reminderRows = await prisma.setting.findMany({ where: { tenantId, group: CUSTOMER_REMINDER_GROUP, key: { in: items.map(item => item.id) } } });
  const remindersById = new Map(reminderRows.map(row => [row.key, parseCustomerReminders(row.value)]));
  const byId = new Map(items.map((item) => [item.id, item]));
  // Held source invoices have no ledger postings. Flag their customers rather than
  // presenting a partially migrated ledger as a fully reconciled closing balance.
  const held = items.length ? await prisma.legacyRecord.findMany({
    where: { tenantId, status: "REVIEW", sourceTable: "user_bills" },
    select: { data: true },
  }) : [];
  const heldByParty = new Map<string, number>();
  const origins = items.length ? await prisma.legacyRecord.findMany({
    where: { tenantId, sourceTable: "user_cust_vendor_details", targetModel: "Customer", targetId: { in: items.map((item) => item.id) } },
    select: { sourceId: true, targetId: true },
  }) : [];
  const customerBySource = new Map(origins.map((origin) => [origin.sourceId, origin.targetId!]));
  for (const item of items) if (item.code.startsWith("LISOFT-C-")) customerBySource.set(item.code.slice("LISOFT-C-".length), item.id);
  for (const record of held) {
    const source = record.data as Record<string, unknown> | null;
    if (source && typeof source.billto === "string") {
      const id = customerBySource.get(source.billto);
      if (id) heldByParty.set(id, (heldByParty.get(id) ?? 0) + 1);
    }
  }
  return { items: ranked.items.flatMap((rank) => {
    const item = byId.get(rank.id);
      return item ? [{ ...item, ...(remindersById.get(item.id) ?? parseCustomerReminders()), portalEnabled: item.portalEnabled && item.portalUser?.status === "ACTIVE", invoiceCount: rank.invoiceCount, subscriptionCount: rank.subscriptionCount,
      currentOutstanding: rank.outstanding.toFixed(2),
      ledgerOutstanding: rank.ledgerOutstanding.toFixed(2),
      heldInvoiceCount: balancesAccepted ? 0 : heldByParty.get(item.id) ?? 0,
    }] : [];
  }), total: ranked.total, totalOutstanding: ranked.totalOutstanding, page: q.page, limit: q.limit };
}

export async function getCustomer(tenantId: string, id: string) {
  const customer = await prisma.customer.findFirst({
    where: { id, tenantId },
    include: {
      subscribers: { include: { plans: { where: { endDate: null }, include: { plan: true } } } },
      portalUser: { select: { id: true, email: true, status: true, lastLoginAt: true } },
    },
  });
  if (!customer) throw notFound("Customer");
  return { ...customer, ...await customerReminders(tenantId, id), portalEnabled: customer.portalEnabled && customer.portalUser?.status === "ACTIVE" };
}

export async function createCustomer(tenantId: string, input: CustomerInput) {
  const { paymentReminderEmailEnabled, paymentReminderWhatsappEnabled, ...customerInput } = input;
  validateGst(input);
  if(input.whatsappInvoiceEnabled&&!normalizeWhatsappPhone(input.whatsappPhone||input.phone))throw badRequest("Set a valid WhatsApp number or customer phone before enabling invoice delivery");
  try {
    return await prisma.$transaction(async (tx) => {
      // Serialize quota checks for concurrent imports belonging to this tenant.
      await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { maxCustomers: true } });
      const customerCount = await tx.customer.count({ where: { tenantId } });
      if (customerCount >= tenant.maxCustomers) throw conflict(`Customer license limit reached (${tenant.maxCustomers})`);
      const code = await allocateNumber(tx, tenantId, "CUSTOMER");
      const customer = await tx.customer.create({
        data: { ...customerInput, portalEnabled: false, openingBalance: new Prisma.Decimal(input.openingBalance), tenantId, code },
      });
      const reminders = await saveCustomerReminders(tx, tenantId, customer.id, { paymentReminderEmailEnabled, paymentReminderWhatsappEnabled });
      return { ...customer, ...reminders };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw conflict("A customer with this phone number already exists");
    }
    throw err;
  }
}

export async function updateCustomer(tenantId: string, id: string, input: Partial<CustomerInput>) {
  const { paymentReminderEmailEnabled, paymentReminderWhatsappEnabled, ...customerInput } = input;
  const db = forTenant(prisma, tenantId);
  const existing = await db.customer.findFirst({ where: { id } });
  if (!existing) throw notFound("Customer");
  const whatsappEnabled=input.whatsappInvoiceEnabled??existing.whatsappInvoiceEnabled;
  const whatsappPhone=input.whatsappPhone===undefined?existing.whatsappPhone:input.whatsappPhone;
  const phone=input.phone===undefined?existing.phone:input.phone;
  if(whatsappEnabled&&!normalizeWhatsappPhone(whatsappPhone||phone))throw badRequest("Set a valid WhatsApp number or customer phone before enabling invoice delivery");
  const portalUser = await prisma.user.findFirst({ where: { tenantId, customerId: id, userType: "CUSTOMER" } });
  if (portalUser && input.email !== undefined && !input.email) throw badRequest("Primary email is required for this customer's portal account");
  validateGst({
    gstin: "gstin" in input ? input.gstin : existing.gstin ?? undefined,
    gstTreatment: input.gstTreatment ?? (existing.gstTreatment as CustomerInput["gstTreatment"]),
    stateCode: input.stateCode ?? existing.stateCode ?? undefined,
  });
  try {
    return await prisma.$transaction(async (tx) => {
      if (portalUser && input.email && input.email !== existing.email) {
        await tx.user.update({ where: { id: portalUser.id }, data: { email: input.email } });
        await tx.refreshToken.updateMany({ where: { userId: portalUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      const customer = await tx.customer.update({
        where: { id },
        data: {
          ...customerInput,
          gstin: "gstin" in input ? input.gstin ?? null : undefined,
          openingBalance: input.openingBalance !== undefined ? new Prisma.Decimal(input.openingBalance) : undefined,
        },
      });
      const reminders = await saveCustomerReminders(tx, tenantId, id, { paymentReminderEmailEnabled, paymentReminderWhatsappEnabled });
      return { ...customer, ...reminders };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw conflict("Customer phone or portal email is already in use");
    }
    throw err;
  }
}

/** Every enablement sets a chosen password; account and access flags change atomically. */
export async function setPortalAccess(tenantId: string, id: string, enable: boolean, password?: string, actorId?: string) {
  if (enable && (!password || password.length < 8 || Buffer.byteLength(password, "utf8") > 72)) throw badRequest("Set a portal password of at least 8 characters and at most 72 UTF-8 bytes");
  const passwordHash = enable ? await bcrypt.hash(password!, 12) : undefined;
  try {
    return await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const customer = await tx.customer.findFirst({ where: { id, tenantId }, include: { portalUser: true } });
      if (!customer) throw notFound("Customer");
      if (enable && !customer.email) throw badRequest("Set the customer's primary email before enabling portal access");
      if (enable && !customer.isActive) throw badRequest("Reactivate the customer before enabling portal access");
      if (customer.portalUser && customer.portalUser.userType !== "CUSTOMER") throw badRequest("Invalid customer portal account");
      if (customer.portalUser) {
        await tx.user.update({ where: { id: customer.portalUser.id }, data: enable
          ? { status: "ACTIVE", passwordHash, email: customer.email!, name: customer.name, failedLogins: 0, lockoutUntil: null }
          : { status: "INACTIVE" } });
        await tx.refreshToken.updateMany({ where: { userId: customer.portalUser.id, revokedAt: null }, data: { revokedAt: new Date() } });
      } else if (enable) {
        const role = await tx.role.findFirst({ where: { tenantId: null, code: "CUSTOMER" } });
        await tx.user.create({ data: { tenantId, userType: "CUSTOMER", customerId: customer.id, name: customer.name, email: customer.email!, phone: customer.phone, passwordHash: passwordHash!, ...(role ? { roles: { create: { roleId: role.id } } } : {}) } });
      }
      await tx.customer.update({ where: { id }, data: { portalEnabled: enable } });
      if (actorId) await tx.auditLog.create({ data: { tenantId, userId: actorId, action: enable ? "CUSTOMER_PORTAL_ENABLED" : "CUSTOMER_PORTAL_DISABLED", entity: "Customer", entityId: id, after: { enabled: enable, passwordChanged: enable } } });
      return { enabled: enable };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw conflict("That primary email is already used by another account in this tenant");
    throw error;
  }
}

/** Status is independent of legacy GST/contact validation. Deactivation revokes portal sessions. */
export async function setCustomerStatus(tenantId:string,id:string,isActive:boolean,actorId:string) {
 return prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT id FROM "Customer" WHERE id=${id} AND "tenantId"=${tenantId} FOR UPDATE`;
  const current=await tx.customer.findFirst({where:{tenantId,id}});if(!current)throw notFound("Customer");
  const result=await tx.customer.update({where:{id},data:{isActive,...(!isActive?{portalEnabled:false}:{})}});
  if(!isActive){const users=await tx.user.findMany({where:{tenantId,customerId:id,userType:"CUSTOMER"},select:{id:true}});
   await tx.user.updateMany({where:{id:{in:users.map(u=>u.id)}},data:{status:"INACTIVE"}});
   await tx.refreshToken.updateMany({where:{userId:{in:users.map(u=>u.id)},revokedAt:null},data:{revokedAt:new Date()}});
  }
  await tx.auditLog.create({data:{tenantId,userId:actorId,action:"CUSTOMER_STATUS_UPDATED",entity:"Customer",entityId:id,before:{isActive:current.isActive},after:{isActive}}});return result;
 });
}
export async function deleteInactiveCustomer(tenantId:string,id:string,actorId:string) {
 try{return await prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT id FROM "Customer" WHERE id=${id} AND "tenantId"=${tenantId} FOR UPDATE`;
  const customer=await tx.customer.findFirst({where:{tenantId,id},include:{_count:{select:{invoices:true,payments:true,subscribers:true,salesDocuments:true,complaints:true}}}});
  if(!customer)throw notFound("Customer");if(customer.isActive)throw badRequest("Deactivate the customer before deletion");
  if(!customer.openingBalance.isZero()||await tx.ledgerEntry.count({where:{tenantId,partyType:"CUSTOMER",partyId:id}}))throw conflict("Customer has an opening balance or ledger transactions and cannot be deleted");
  if(Object.values(customer._count).some(n=>n>0))throw conflict("Customer is linked to business documents or subscriptions; retain as inactive");
  const users=await tx.user.findMany({where:{tenantId,customerId:id,userType:"CUSTOMER"},select:{id:true}});
  await tx.refreshToken.updateMany({where:{userId:{in:users.map(u=>u.id)},revokedAt:null},data:{revokedAt:new Date()}});
  await tx.user.updateMany({where:{id:{in:users.map(u=>u.id)}},data:{customerId:null,status:"INACTIVE"}});
  await tx.auditLog.create({data:{tenantId,userId:actorId,action:"CUSTOMER_DELETED",entity:"Customer",entityId:id,before:{code:customer.code,name:customer.name,isActive:false}}});
  await tx.customer.delete({where:{id}});return {deleted:true};
 },{isolationLevel:"Serializable"});}catch(error){if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==="P2003")throw conflict("Customer is linked to business records; retain as inactive");throw error;}
}
