// Cloud mode: a main-process request (an account connect flow's `meta/exchange`, …) answered
// `403 reauth_required`. The password is asked in ONE place, the page's dialog (the same one its
// own requests use, features/cloud): the main process asks the page to show it, the page posts
// `/api/auth/reauth` itself and says whether it worked; the request is then retried once.
export class ReauthBroker {
  private next = 1;
  private pending = new Map<number, (ok: boolean) => void>();

  constructor(
    /** Ask the page to show the dialog; false when there is no page to ask. */
    private readonly ask: (id: number) => boolean,
    private readonly timeoutMs = 5 * 60_000,
  ) {}

  /** True once the password was checked again; false when cancelled, timed out or no page. */
  request(): Promise<boolean> {
    const id = this.next++;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.done(id, false), this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      if (!this.ask(id)) this.done(id, false);
    });
  }

  done(id: number, ok: boolean): void {
    const resolve = this.pending.get(id);
    if (!resolve) return;
    this.pending.delete(id);
    resolve(ok);
  }
}

/** Runs `call`; on a `reauth_required` failure asks for the password once and retries. */
export async function withReauth<T>(
  call: () => Promise<T>,
  reauth: (() => Promise<boolean>) | null,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!reauth || (error as { code?: unknown }).code !== "reauth_required") throw error;
    if (!(await reauth())) throw error;
    return call();
  }
}
