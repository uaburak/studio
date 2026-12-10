/**
 * The post editor's AI tools hand a job temporary files ("Bir görsel = tek dosya", contract
 * `isTemporaryAsset`): the picture as the layer shows it and the lasso's mask. They are needed by
 * that job only, so the job deletes them when it ends (done, or failed for good); the Hub's purge
 * takes what is left behind.
 */
import { ApiError, type Asset, isTemporaryAsset } from "@studio/contract";
import type { AgentDeps } from "../agent.ts";

/** Deletes the inputs that are temporary files; a person's own file is never touched. */
export async function deleteTemporaryInputs(
  deps: Pick<AgentDeps, "api" | "logger">,
  inputs: readonly Asset[],
  tag: string,
): Promise<void> {
  const seen = new Set<string>();
  for (const asset of inputs) {
    if (seen.has(asset.id) || !isTemporaryAsset(asset)) continue;
    seen.add(asset.id);
    try {
      await deps.api.client.assets.delete(asset.id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) continue;
      deps.logger.warn(
        `${tag} could not delete the temporary input ${asset.id}: ${(error as Error).message}`,
      );
    }
  }
}
