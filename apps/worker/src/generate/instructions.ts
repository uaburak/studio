/**
 * The owner's own instruction of a `content.generate` job. The worker adds the named products'
 * facts to `payload.instructions` for the designer (handler.ts); whether the job revises a base
 * version and what its version note says read the owner's words only — a job with no instruction
 * that names a product is a new design, not a "revision" of its product data.
 */
const own = new WeakMap<object, string | undefined>();

/** Adds `facts` to the payload's instructions, keeping the owner's own words aside. */
export function addProductFacts(
  payload: { instructions?: string | undefined },
  facts: string,
): void {
  if (!own.has(payload)) own.set(payload, payload.instructions);
  payload.instructions = [payload.instructions ?? "", facts].filter(Boolean).join("\n\n");
}

/** The owner's own instruction (trimmed; "" when none), without the added product facts. */
export function ownInstruction(payload: { instructions?: string | undefined }): string {
  return ((own.has(payload) ? own.get(payload) : payload.instructions) ?? "").trim();
}
