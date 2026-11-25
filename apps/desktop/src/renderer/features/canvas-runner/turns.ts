// The canvas runner page's turns: one job at a time, in the order they ask (FIFO). A job holds its
// turn until it releases it; a long job (`canvas.import`) can release it, queue again behind the
// jobs that came meanwhile (a design session's calls) and go on when its turn comes back.

export class TurnQueue {
  private tail: Promise<void> = Promise.resolve();

  /** Waits for the turn; resolves with its release (idempotent). */
  acquire(): Promise<() => void> {
    let open!: () => void;
    const done = new Promise<void>((resolve) => {
      open = resolve;
    });
    const before = this.tail;
    this.tail = before.then(() => done);
    let released = false;
    return before.then(() => () => {
      if (released) return;
      released = true;
      open();
    });
  }
}
