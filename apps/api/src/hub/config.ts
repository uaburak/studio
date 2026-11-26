/**
 * Hub timing. All deadlines are absolute ms timestamps stored in D1
 * (`jobs.lease_expires_at`), so they survive Durable Object restarts; the DO
 * alarm only decides *when* the Hub looks at them again.
 */
export const HUB_TIMING = {
  /** A dispatched job must be acknowledged within this time, else it is requeued (no attempt consumed). */
  ackTimeoutMs: 20_000,
  /** Lease granted by ack / progress / heartbeat. The worker heartbeats every 15 s by default. */
  leaseTtlMs: 60_000,
  /** After a cancel request the worker has this long to confirm before the Hub marks the job cancelled. */
  cancelGraceMs: 30_000,
  /** A worker socket silent for this long (pings included) is treated as gone and closed. */
  staleWorkerMs: 90_000,
  /**
   * While a worker is connected and jobs run or wait, the Hub re-checks the queue at least this
   * often (safety net).
   */
  sweepIntervalMs: 60_000,
  /**
   * While a worker is connected but no job runs or waits: the sweep (stale sockets, the
   * engagement check every 5 min, the hourly purge) runs this often. Every new job, result and
   * (re)connect still dispatches at once; this is only the safety net.
   */
  idleSweepIntervalMs: 5 * 60_000,
  /**
   * lastSeen is written to DO storage at most this often per socket (it is also written when the
   * socket closes or goes stale; the live value is in the socket's attachment).
   */
  presencePersistMs: 5 * 60_000,
  /**
   * While a worker is connected the sweep runs at least every `sweepIntervalMs`; a gap longer
   * than this since the last one means the Hub itself was suspended (the Mac slept, C-10). Then
   * no lease is treated as expired and no socket as stale in that sweep: everyone gets one more
   * lease to check in.
   */
  suspendGapMs: 90_000,
} as const;

/** Jobs sent in a `jobs.snapshot`. */
export const SNAPSHOT_LIMIT = 50;

/** WebSocket close codes the Hub uses (4000-4999 are application codes). */
export const CLOSE = {
  unsupportedProtocol: 4000,
  superseded: 4002,
  stale: 4003,
  /** The device behind a client stream was revoked (routes/devices.ts). */
  revoked: 4004,
} as const;
