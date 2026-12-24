import type { FastifyInstance } from "fastify";

/** The reports, as JSON and as CSV (docs/design/phase-6/polish.md §1.8 and §1.9). Read-only, so viewers may use them. */
export async function reportsRoutes(_app: FastifyInstance): Promise<void> {}
