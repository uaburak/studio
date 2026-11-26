/*
 * A job's requirements (`jobs.requirements`), computed once when the job is created: from the
 * payload (contract worker-features.ts `jobRequirementsFor`) plus what only the database knows
 * — the engine of the version a revision starts from, the kind of the template a fill uses.
 * The Hub dispatches the job only to a worker whose `hello.features` meet them.
 */
import { chatOnlyEngineOf, type JobRequirementContext, jobRequirementsFor } from "@studio/contract";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { contentTemplates, contentVersionSlides, contentVersions } from "../db/schema.ts";

/** Stored value: null when the job has no requirement (most jobs). */
export function requirementsColumn(
  type: string,
  payload: Record<string, unknown>,
  context: JobRequirementContext = {},
): string[] | null {
  const list = jobRequirementsFor(type, payload, context);
  return list.length > 0 ? list : null;
}

/** The database facts `jobRequirementsFor` reads for a `content.generate` payload. */
export async function requirementContext(
  db: Db,
  type: string,
  payload: Record<string, unknown>,
  contentId: string | null | undefined,
): Promise<JobRequirementContext> {
  if (type !== "content.generate") return {};
  const context: JobRequirementContext = {};
  const template = payload.template as { templateId?: unknown } | undefined;
  if (template && typeof template.templateId === "string") {
    const row = await db.query.contentTemplates.findFirst({
      where: eq(contentTemplates.id, template.templateId),
      columns: { kind: true },
    });
    context.templateKind = row?.kind ?? null;
  }
  const base = payload.baseVersion;
  if (!payload.engine && typeof base === "number" && contentId) {
    const slides = await db
      .select({ html: contentVersionSlides.html })
      .from(contentVersionSlides)
      .innerJoin(contentVersions, eq(contentVersions.id, contentVersionSlides.versionId))
      .where(and(eq(contentVersions.contentId, contentId), eq(contentVersions.version, base)))
      .orderBy(asc(contentVersionSlides.position));
    context.baseVersionEngine = chatOnlyEngineOf(slides);
  }
  return context;
}

/** `requirementsColumn` with the database facts read first. */
export async function computeRequirements(
  db: Db,
  type: string,
  payload: Record<string, unknown>,
  contentId: string | null | undefined,
): Promise<string[] | null> {
  return requirementsColumn(type, payload, await requirementContext(db, type, payload, contentId));
}
