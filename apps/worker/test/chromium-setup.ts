// Once per test run (vitest globalSetup): can Chromium be launched here? The renderer suites
// read the answer with `inject("chromiumAvailable")` and skip themselves when it can't (or when
// STUDIO_SKIP_RENDER=1), instead of each launching a browser at import time to find out.
import { isChromiumAvailable } from "@studio/design-kit/render";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    chromiumAvailable: boolean;
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const skip = process.env.STUDIO_SKIP_RENDER === "1";
  project.provide("chromiumAvailable", skip ? false : await isChromiumAvailable());
}
