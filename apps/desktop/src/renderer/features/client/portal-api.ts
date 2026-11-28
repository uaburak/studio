// The customer surface's calls: the contract's typed client (`createApiClient(...).client`,
// packages/contract client.ts), which only reaches `/api/client/*`, plus the account's own
// `/api/auth/*`. Every answer is validated against the contract's schemas (a mismatch fails
// loudly). Requests go to the page's own origin; in cloud mode the main process adds the session
// (lib/api.ts, main/protocol.ts).
import {
  type ApiClient,
  type AuthMe,
  createApiClient,
  type PasswordChange,
} from "@studio/contract";

type ClientSurface = ApiClient["client"];

export type ClientPortalApi = ClientSurface & {
  me(): Promise<AuthMe>;
  changePassword(input: PasswordChange): Promise<void>;
};

export function createClientPortalApi(
  doFetch: typeof fetch = (input, init) => globalThis.fetch(input, init),
): ClientPortalApi {
  // Same origin: the renderer's requests go through the app's own protocol / proxy.
  const api = createApiClient({ baseUrl: "", fetch: doFetch });
  return {
    ...api.client,
    me: () => api.auth.me(),
    changePassword: (input) => api.auth.changePassword(input),
  };
}
