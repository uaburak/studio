import { apiPublishes, type PublishModeEnv } from "../lib/mode.ts";
import type { Publisher } from "./object.ts";

type KickEnv = PublishModeEnv & { PUBLISHER: DurableObjectNamespace<Publisher> };

/**
 * A schedule changed (created, moved, cancelled, published now, its post or account changed):
 * the API publisher wakes no later than the next thing it has to do. One Durable Object call per
 * change, never per read; never fatal (the alarm it already has stays). No-op unless the API
 * publishes (cloud mode with `STUDIO_DIRECT_PUBLISH=1`).
 */
export async function kickPublisher(env: KickEnv): Promise<void> {
  if (!apiPublishes(env)) return;
  try {
    await env.PUBLISHER.getByName("main").kick();
  } catch (error) {
    console.warn("api: could not wake the publisher", error);
  }
}
