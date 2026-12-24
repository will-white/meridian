import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { listAudit, undoBatch } from "@meridian/db";
import { AuditList, AuditQuery, AuditUndoBody, AuditUndoResponse } from "@meridian/shared";
import { toAuditEntryView } from "../views/plan.js";
import { auditContext, resolveToday, usePlanErrors } from "./plan.js";

/** Edit history (spec: Security), and the undo of one batch of the plan's part of it (Phase 2 plan audit decision A30). */
export async function auditRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  usePlanErrors(app);

  r.get("/audit", { schema: { querystring: AuditQuery, response: { 200: AuditList } } }, async (request) => {
    const q = request.query;
    const result = await listAudit(app.db, {
      limit: q.limit,
      ...(q.entity !== undefined ? { entity: q.entity } : {}),
      ...(q.entities !== undefined ? { entities: q.entities } : {}),
      ...(q.entityId !== undefined ? { entityId: q.entityId } : {}),
      ...(q.action !== undefined ? { action: q.action } : {}),
      ...(q.batchId !== undefined ? { batchId: q.batchId } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      ...(q.wholeBatches !== undefined ? { wholeBatches: q.wholeBatches } : {}),
    });
    return { items: result.items.map(toAuditEntryView), nextCursor: result.nextCursor };
  });

  r.post("/audit/undo", { schema: { body: AuditUndoBody, response: { 200: AuditUndoResponse } } }, async (request) => {
    const { batchId, entityId, force, today } = request.body;
    const ctx = { ...auditContext(request), today: await resolveToday(app, today), now: app.now() };
    const { undone } = await undoBatch(app.db, { batchId, force, ...(entityId !== undefined ? { entityId } : {}) }, ctx);
    return { batchId: ctx.batchId, undone };
  });
}
