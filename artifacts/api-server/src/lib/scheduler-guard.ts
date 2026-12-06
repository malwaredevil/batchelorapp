/**
 * Persisted last-run guard for in-process schedulers.
 *
 * Every in-process scheduler in this codebase (hallmark events scan, gmail
 * scan, calendar trip scan, travels nudges, reminders) fires an unconditional
 * `void run()` immediately on module load, with no check for whether it just
 * ran. During active development the API server workflow restarts on every
 * code change — sometimes dozens of times per hour — so each restart used to
 * re-trigger a full AI-calling run with zero cooldown. For schedulers that
 * call multiple AI models per run (web search + multi-model consensus, or an
 * AI classification pass over every connected calendar's event window) this
 * turned "restart the server 20 times while iterating" into "pay for 20 full
 * scans," which is how a single dev session can quietly burn a large AI
 * spend without any single request looking abusive on its own.
 *
 * shouldRunScheduledTask() closes that gap with an atomic, DB-persisted
 * "claim the run" check: it only returns true (permission to run) if the
 * last successful run for this task name was more than `minIntervalMs` ago,
 * and it updates the timestamp in the same statement so two racing calls
 * (e.g. two instances waking up at once) can't both claim the same run.
 * Persisting in Postgres — not in-process memory — is the whole point: it
 * must survive the exact restarts that caused the problem.
 */
import { sql } from "drizzle-orm";
import * as Sentry from "@sentry/node";
import { db } from "@workspace/db";
import { logger } from "./logger";
import { withRetry } from "./retry";

/**
 * Sentry Cron Monitoring: Sentry's free/Developer plan allows exactly ONE
 * Cron Monitor for the whole organization (confirmed via the "Cron Monitors
 * budget consumed: 1/1" quota email after this originally shipped as one
 * monitor per scheduler — see startSchedulerHeartbeat below for the fix).
 * Per-taskName check-ins are intentionally NOT sent from here anymore; only
 * the single shared heartbeat monitor reports to Sentry. This function still
 * does the real work — the atomic DB-persisted claim — which is unrelated to
 * Sentry and unaffected by the quota.
 */
const HEARTBEAT_MONITOR_SLUG = "scheduled-tasks-heartbeat";
const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Poll for persisted due work independently of the task's execution interval.
 * A denied startup claim must not delay the next check by a full task period.
 * The atomic claim still controls when work may actually run.
 */
export function getSchedulerPollIntervalMs(taskIntervalMs: number): number {
  return Math.min(taskIntervalMs, HEARTBEAT_INTERVAL_MS);
}

/**
 * Grace period before the heartbeat's very FIRST staleness check. Every
 * in-process scheduler (travels-nudges, gmail-scan, calendar-scan, etc.)
 * fires an unconditional `void run()` on module load, same as the heartbeat
 * itself. On a cold boot after a long autoscale sleep, last_success_at for
 * an hourly task can already be >90min old (server was asleep, not just
 * idle) — so if the heartbeat's own first tick fires before that task's own
 * first-tick catch-up run has finished (a few hundred ms to a few seconds,
 * per the logs), it reads stale DB state and reports a false "gone silent"
 * error, even though the task self-heals a moment later in the same boot.
 * This was confirmed as the cause of recurring NODE-EXPRESS-25/26 Sentry
 * cron-failure alerts. Delaying the first check gives every fallback
 * scheduler's boot-time run room to complete and call
 * recordScheduledTaskSuccess before we look.
 */
const FIRST_CHECK_DELAY_MS = 3 * 60 * 1000; // 3 minutes

/**
 * Every in-process scheduler registers its own `setInterval(fn, N)` with the
 * SAME N it passes to shouldRunScheduledTask() as minIntervalMs (see e.g.
 * reminder-scheduler.ts). The JS timer's clock starts ticking the instant
 * the scheduler module loads, but the DB claim it's compared against
 * (last_run_at) doesn't get written until an async round trip completes —
 * which on a cold boot can trail the timer's start by several seconds while
 * migrations/bucket-provisioning/other schedulers' own startup claims are
 * still in flight. Because both clocks use the literal same duration, that
 * one-time startup lag becomes permanent: every Nth-hour timer tick lands a
 * few seconds BEFORE its claim's `now() - last_run_at > N` becomes true, so
 * the claim is denied, last_run_at doesn't advance, and the task only
 * actually gets to run on alternating ticks (~2N apart) forever — which is
 * both fewer real runs than intended and, once 2N exceeds the shared
 * heartbeat's tolerance window, a recurring false "gone silent" Sentry
 * alert even though nothing is actually broken (confirmed against
 * production logs: a task claimed at T, denied again at T+~(N-12s), then
 * claimed at T+2N with `overdueMs` matching the alternating-skip math).
 * Subtracting a small grace period before comparing means a timer firing
 * essentially on time will always satisfy the claim, restoring the
 * intended once-per-N-ms cadence. `expected_interval_ms` (used by the
 * heartbeat's OWN staleness math) still stores the true, ungraced N.
 */
export const CLAIM_GRACE_MS = 2 * 60 * 1000; // 2 minutes

/**
 * How long a claimed-but-not-yet-succeeded run is treated as "still in
 * progress" rather than "abandoned". Shared between claimScheduledTaskRun's
 * crash-recovery arm (a stuck claim can be re-claimed once it's this old) and
 * the heartbeat's staleness anchor below (a claim younger than this is
 * evidence the task is actively working, not stale). Named once here so the
 * two stay in sync instead of drifting as separate hardcoded "10 minutes"
 * literals — see recordScheduledTaskSuccess-adjacent comment in the
 * heartbeat for why the second use matters.
 */
export const STUCK_CLAIM_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Records that a scheduled task completed successfully.
 * Call this after the task's work finishes without error so that
 * scheduler_runs.last_success_at is kept up to date for observability.
 * Returns whether completion was persisted. A recording failure is non-fatal:
 * callers must not replay completed work merely because its marker failed.
 */
export async function recordScheduledTaskSuccess(
  taskName: string,
): Promise<boolean> {
  try {
    await withRetry(
      () =>
        db.execute(sql`
          UPDATE scheduler_runs
          SET last_success_at = now()
          WHERE name = ${taskName}
        `),
      {
        label: `scheduler-guard: record success (${taskName})`,
      },
    );
    logger.info(
      { taskName, diagnosticStage: "completion_recorded" },
      "scheduler-guard: task success recorded",
    );
    return true;
  } catch (err) {
    logger.warn(
      {
        err,
        taskName,
        diagnosticStage: "completion_record_failed",
        workCompleted: true,
      },
      "scheduler-guard: failed to record task success — continuing",
    );
    return false;
  }
}

/**
 * Records that a scheduled task's run threw. Call this from the same catch
 * block that already logs the failure. Deliberately a no-op beyond that log
 * line: last_success_at simply won't advance, which is exactly what the
 * shared heartbeat (below) uses to detect a stuck/failing task — no separate
 * failure bookkeeping needed.
 */
export function recordScheduledTaskFailure(_taskName: string): void {
  // Intentionally a no-op: absence of a fresh last_success_at IS the signal.
  // Kept as a named export so call sites read clearly and can gain real
  // behavior later without touching every scheduler file again.
}

/**
 * Returns true if at least `minIntervalMs` has elapsed since the last
 * successful run for `taskName` (or if this task has never run before).
 * Claiming updates last_run_at immediately, before the caller's work even
 * starts, so concurrent instances racing the same INSERT ON CONFLICT cannot
 * both claim the same window — PostgreSQL's row-level lock on the conflict
 * target serialises them, and after the first winner sets last_run_at to
 * now() the loser's WHERE clause evaluates against the updated row and fails.
 *
 * The WHERE clause uses two arms to handle crash recovery cleanly:
 *
 *   Arm 1 (normal cadence):  last_run_at is old enough → claim.
 *
 *   Arm 2 (crash recovery):  last_run_at is recent (a deployment restart
 *     killed the previous run before it could call recordScheduledTaskSuccess)
 *     but last_success_at is stale.  We allow a fresh claim once the stale
 *     claim is at least 10 minutes old — well beyond any concurrent-claim
 *     race window (milliseconds) while still within the normal 60-minute
 *     interval, so recovery happens within the same hour.  These lightweight
 *     tasks finish in seconds, so 10 minutes is a safe run-timeout threshold.
 *
 * Also refreshes expected_interval_ms every call (claimed or not) so the
 * shared heartbeat always knows this task's current cadence.
 */
export async function shouldRunScheduledTask(
  taskName: string,
  minIntervalMs: number,
  options: {
    recoverStuckClaims?: boolean;
    utcDate?: string;
    /** Opt-in cooldown for retry-safe work, including a never-successful run. */
    incompleteRetryIntervalMs?: number;
  } = {},
): Promise<boolean> {
  // One retry after a short delay before giving up. Supabase's pooler
  // occasionally drops an idle connection mid-claim ("Connection terminated
  // unexpectedly") — a transient blip lasting well under a second. Without a
  // retry, a single blip made this function fail closed (skip the run), and
  // because the heartbeat's stale tolerance is only max(15min, interval/2),
  // one skipped 30-minute task pushed its next successful run close enough
  // to the tolerance edge to fire a false "gone silent" alert. Retrying once
  // absorbs the blip instead of turning it into a missed run.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await claimScheduledTaskRun(
        taskName,
        minIntervalMs,
        options.utcDate ? false : (options.recoverStuckClaims ?? true),
        options.utcDate,
        options.utcDate ? undefined : options.incompleteRetryIntervalMs,
      );
    } catch (err) {
      if (attempt === 2) {
        // Fail closed on the side of NOT running an expensive AI job if the
        // guard itself is broken (e.g. table missing before bootstrap runs) —
        // better to skip a scheduled scan than to silently disable the cost
        // protection it exists for.
        logger.error(
          { err, taskName },
          "scheduler-guard: failed to check/claim run after retry — skipping this run as a precaution",
        );
        return false;
      }
      logger.warn(
        { err, taskName },
        "scheduler-guard: claim attempt failed, retrying once",
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  return false;
}

async function claimScheduledTaskRun(
  taskName: string,
  minIntervalMs: number,
  recoverStuckClaims: boolean,
  utcDate?: string,
  incompleteRetryIntervalMs?: number,
): Promise<boolean> {
  // See CLAIM_GRACE_MS doc comment: compare against a slightly shorter
  // window than the nominal interval so a same-duration setInterval tick
  // that lands a few seconds "early" (relative to when the last claim's
  // now() actually committed) still succeeds. expected_interval_ms below
  // still records the true, ungraced minIntervalMs for the heartbeat.
  const claimWindowMs = Math.max(0, minIntervalMs - CLAIM_GRACE_MS);
  // Calendar-day work must not drift through midnight with a rolling cooldown.
  // Freeze the target date for both the claim and its work. Reject a stale/future
  // date before INSERT too, so crossing midnight while awaiting the DB cannot
  // consume the new day's claim for the previous day's work.
  const insertValues = utcDate
    ? sql`SELECT ${taskName}, now(), ${minIntervalMs}, true
          WHERE (now() AT TIME ZONE 'UTC')::date = ${utcDate}::date`
    : sql`VALUES (${taskName}, now(), ${minIntervalMs}, true)`;
  const cadenceDue = utcDate
    ? sql`(scheduler_runs.last_run_at AT TIME ZONE 'UTC')::date < ${utcDate}::date`
    : sql`scheduler_runs.last_run_at
            < now() - (${claimWindowMs}::text || ' milliseconds')::interval`;
  // Opt-in only for idempotent work. Keep the same atomic claim and persisted
  // cooldown across instances/restarts; never enable this for ambiguous sends.
  const incompleteRetryDue =
    incompleteRetryIntervalMs !== undefined &&
    Number.isFinite(incompleteRetryIntervalMs) &&
    incompleteRetryIntervalMs >= STUCK_CLAIM_THRESHOLD_MS
      ? sql`(
          (scheduler_runs.last_success_at IS NULL
            OR scheduler_runs.last_run_at > scheduler_runs.last_success_at)
          AND scheduler_runs.last_run_at
            < now() - (${incompleteRetryIntervalMs}::text || ' milliseconds')::interval
        )`
      : sql`false`;

  // Single-statement upsert that atomically records expected_interval_ms AND
  // conditionally advances last_run_at.  Previously the interval was written
  // in a separate UPDATE after the claim decision, which meant a scheduler
  // whose interval changed between two consecutive denied calls could leave
  // expected_interval_ms out of sync with the interval that drove each
  // claim's WHERE clause.  Folding both writes into one statement removes
  // that window: Postgres evaluates the CASE conditions and records the new
  // interval in the same row-level lock acquisition.
  //
  // Race-safe claim detection via the schema-backed last_claim_granted column:
  //
  //   Using a DO UPDATE … WHERE clause would make RETURNING emit no rows on
  //   deny (a convenient claim sentinel), but it also prevents the
  //   expected_interval_ms column from being refreshed on denied calls.
  //   Removing the WHERE and inferring the outcome from timestamps instead
  //   (e.g. last_run_at >= statement_timestamp()) is not race-safe: a
  //   statement that starts before a concurrent winner can resume after the
  //   winner's lock-and-commit and read the winner's newer timestamp, falsely
  //   reporting itself as claimed.
  //
  //   The only correct approach is to embed the claim decision as a value
  //   computed under the ON CONFLICT row lock from the pre-update row state,
  //   and surface it directly in RETURNING.  last_claim_granted does exactly
  //   that: its CASE expression is evaluated by PostgreSQL against the
  //   original row values under the exclusive conflict lock, before any of
  //   this statement's writes are applied.  This guarantees:
  //
  //     • Fresh INSERT (no conflict): VALUES sets last_claim_granted = true.
  //     • DO UPDATE, claim granted: CASE yields true; last_run_at advances.
  //     • DO UPDATE, claim denied: CASE yields false; last_run_at unchanged.
  //
  //   Concurrent-loser correctness: when statement B loses the row lock to
  //   statement A, B's ON CONFLICT re-evaluates under READ COMMITTED against
  //   A's committed row.  A's last_run_at is too recent → CASE yields false
  //   → last_claim_granted = false → RETURNING sends claimed = false. ✓
  const result = await db.execute<{
    name: string;
    claimed: boolean;
    last_run_at: string;
    last_success_at: string | null;
  }>(sql`
      INSERT INTO scheduler_runs (name, last_run_at, expected_interval_ms, last_claim_granted)
      ${insertValues}
      ON CONFLICT (name) DO UPDATE
        SET
          -- Always refresh the interval so the heartbeat's tolerance window
          -- always reflects the interval that drove this claim decision.
          expected_interval_ms = EXCLUDED.expected_interval_ms,
          -- Set last_claim_granted first: its CASE is evaluated against the
          -- pre-update row under the exclusive conflict lock, so it accurately
          -- records whether THIS call grants the claim regardless of concurrent
          -- contenders (see race-safety discussion in the comment above).
          last_claim_granted = CASE
            WHEN (
              -- Arm 1: normal cadence — last claim was long enough ago
              ${cadenceDue} OR ${incompleteRetryDue}
            ) OR (
              -- Arm 2: crash recovery — the previous claim never completed
              -- (last_run_at > last_success_at) and enough time has passed to
              -- rule out a short active claim. Long-running jobs can disable
              -- early recovery and retain their normal cadence after a crash.
              ${recoverStuckClaims}::boolean
              AND scheduler_runs.last_success_at IS NOT NULL
              AND scheduler_runs.last_run_at > scheduler_runs.last_success_at
              AND scheduler_runs.last_success_at
                < now() - (${claimWindowMs}::text || ' milliseconds')::interval
              AND scheduler_runs.last_run_at
                < now() - (${STUCK_CLAIM_THRESHOLD_MS}::text || ' milliseconds')::interval
            )
            THEN true
            ELSE false
          END,
          -- Advance last_run_at iff the claim is granted (same condition).
          last_run_at = CASE
            WHEN (
              ${cadenceDue} OR ${incompleteRetryDue}
            ) OR (
              ${recoverStuckClaims}::boolean
              AND scheduler_runs.last_success_at IS NOT NULL
              AND scheduler_runs.last_run_at > scheduler_runs.last_success_at
              AND scheduler_runs.last_success_at
                < now() - (${claimWindowMs}::text || ' milliseconds')::interval
              AND scheduler_runs.last_run_at
                < now() - (${STUCK_CLAIM_THRESHOLD_MS}::text || ' milliseconds')::interval
            )
            THEN now()
            ELSE scheduler_runs.last_run_at
          END
      RETURNING
        name,
        last_claim_granted     AS claimed,
        last_run_at::text      AS last_run_at,
        last_success_at::text  AS last_success_at
    `);

  const row = result.rows[0];
  // A calendar date that became stale before the DB statement returns no row.
  // Otherwise the atomic INSERT/UPDATE returns this contender's claim decision.
  const claimed = row?.claimed ?? false;

  if (!claimed && row) {
    // Log last_run_at and last_success_at separately so operators can see
    // exactly why the run was denied without querying the DB directly.
    // Using COALESCE would obscure crash-recovery cases: when a process died
    // mid-run, last_run_at is fresh but last_success_at is stale — the deny
    // is driven by last_run_at (Arm 1 cooldown), not by the coalesced value.
    const isActiveClaim =
      row.last_success_at != null &&
      new Date(row.last_run_at) > new Date(row.last_success_at);
    logger.debug(
      {
        taskName,
        lastRunAt: row.last_run_at,
        lastSuccessAt: row.last_success_at,
        intervalMs: minIntervalMs,
        reason: isActiveClaim
          ? "crash-recovery timeout not elapsed"
          : "interval not elapsed since last_run_at",
      },
      `scheduler-guard: skipped — last_run_at ${row.last_run_at}, interval ${Math.round(minIntervalMs / 60_000)}min not elapsed`,
    );
  }

  return claimed;
}

type SchedulerRunRow = {
  name: string;
  last_run_at: string | Date;
  last_success_at: string | Date | null;
  expected_interval_ms: number | null;
};

/**
 * Canonical set of every task name that actively calls shouldRunScheduledTask
 * in this codebase. Used by reconcileSchedulerRuns() to prune orphaned rows
 * left behind when a scheduler is renamed or removed (e.g. the old
 * "reminder-scheduler" that was superseded by "reminders-scheduler").
 *
 * MAINTENANCE: add a name here whenever a new scheduler is introduced and
 * remove (or rename) the entry whenever one is retired — otherwise the retired
 * row will permanently look stale and trip the shared heartbeat.
 */
export const KNOWN_SCHEDULER_NAMES = new Set([
  "birthday-emails",
  "communication-receipt-cleanup",
  "gmail-scan",
  "hallmark-events-sync",
  "integrations-health-nudges",
  "monitoring-scheduler",
  "reminders-scheduler",
  "sentry-error-nudges",
  "travels-calendar-scan",
  "travels-nudges",
  "webhook-side-effect-cleanup",
]);

/**
 * Builds the PostgreSQL `ARRAY[...]::text[]` exclusion expression used in the
 * DELETE statement issued by reconcileSchedulerRuns(). The result is injected
 * via sql.raw() so the names appear verbatim (properly single-quote–escaped)
 * rather than as bind parameters — `name != ALL($1)` with an array bind does
 * not work across all PostgreSQL driver / connection-pooler combinations.
 *
 * Exported for unit testing only — call reconcileSchedulerRuns() in
 * application code.
 * @internal
 */
export function buildReconcileExclusionArray(knownNames: string[]): string {
  return (
    "ARRAY[" +
    knownNames.map((n) => `'${n.replace(/'/g, "''")}'`).join(",") +
    "]::text[]"
  );
}

/**
 * Narrow execute-function type accepted by _reconcileSchedulerRunsCore.
 * Using a plain function alias (not a generic interface method) avoids the
 * structural mismatch between Drizzle's `QueryResult<Assume<T, QueryResultRow>>`
 * return shape and a plain `{ rows: T[] }` object when the real `db` is passed.
 * Unit tests satisfy this by providing an inline async function that returns
 * `{ rows: Array<Record<string, unknown>> }`.
 * @internal
 */
export type ReconcileExecuteFn = (
  query: ReturnType<typeof sql>,
) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * Core reconcile logic: issues the DELETE … RETURNING query via the supplied
 * execute function and returns the names of deleted rows.
 *
 * Separated from reconcileSchedulerRuns() so that unit tests can inject a
 * mock execute function and assert on the returned names without needing a
 * live database.
 * @internal
 */
export async function _reconcileSchedulerRunsCore(
  executeFn: ReconcileExecuteFn,
  knownNames: string[],
): Promise<string[]> {
  const result = await executeFn(sql`
    DELETE FROM scheduler_runs
    WHERE name != ALL(${sql.raw(buildReconcileExclusionArray(knownNames))})
    RETURNING name
  `);
  return result.rows.map((r) => String(r["name"]));
}

/**
 * Deletes any `scheduler_runs` row whose name is NOT in KNOWN_SCHEDULER_NAMES.
 * Call this once at server startup (after migrations, before the heartbeat
 * starts) so that a renamed or removed scheduler cannot leave a permanently-
 * stale row that keeps tripping the shared Sentry Cron Monitor.
 *
 * Non-fatal: a failure is logged as a warning and does not prevent the server
 * from starting.
 */
export async function reconcileSchedulerRuns(): Promise<void> {
  try {
    const knownNames = [...KNOWN_SCHEDULER_NAMES];
    const deleted = await _reconcileSchedulerRunsCore(
      (q) => db.execute(q),
      knownNames,
    );
    if (deleted.length > 0) {
      logger.warn(
        { deleted },
        "scheduler-guard: removed orphaned scheduler_runs rows for retired schedulers",
      );
    } else {
      logger.debug(
        "scheduler-guard: scheduler_runs reconciliation complete — no orphaned rows found",
      );
    }
  } catch (err) {
    logger.warn(
      { err },
      "scheduler-guard: reconcileSchedulerRuns failed — continuing startup without cleanup",
    );
  }
}

/**
 * Starts the single, shared Sentry Cron Monitor for every in-process
 * scheduler. Sentry's free/Developer plan grants exactly one Cron Monitor
 * per org, so instead of one monitor per taskName (which silently hit the
 * quota after the very first one was created), this ticks on its own fixed
 * cadence and inspects every row in scheduler_runs to decide whether ANY
 * task has gone quiet for longer than its own expected interval allows.
 *
 * A task becomes a stale candidate once `now - anchor` exceeds
 * `expected_interval_ms + tolerance` (tolerance = the larger of 15 minutes or
 * half the task's own interval). It is only confirmed stale after one
 * additional HEARTBEAT_INTERVAL_MS. That extra full observation window keeps
 * a task that crosses the tolerance boundary by a few seconds from opening a
 * short-lived Sentry incident, while a task that remains stopped is still
 * reported on the next heartbeat.
 *
 * `anchor` is last_success_at, EXCEPT when last_run_at is both more recent (a
 * claim with no matching success yet) and younger than
 * STUCK_CLAIM_THRESHOLD_MS — that combination means a run is genuinely in
 * progress (or brand-new, when last_success_at is null), so last_run_at is used
 * instead to give it room to finish before being flagged. See the anchor
 * computation below for why this matters for real production incidents, not
 * just brand-new tasks.
 *
 * Per-task detail (which task, how overdue) goes to a structured
 * logger.error/info line — already flowing into Sentry Logs via the pino
 * integration — while Sentry Cron Monitoring itself only ever sees one
 * ok/error check-in for the whole subsystem.
 */
export function startSchedulerHeartbeat(): () => void {
  let stopped = false;
  let startupTimeout: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  const run = async (): Promise<void> => {
    let diagnosticStage = "health_read_failed";
    const checkInId = Sentry.captureCheckIn(
      { monitorSlug: HEARTBEAT_MONITOR_SLUG, status: "in_progress" },
      {
        schedule: {
          type: "interval",
          value: HEARTBEAT_INTERVAL_MS / 60_000,
          unit: "minute",
        },
        checkinMargin: 10,
        maxRuntime: 5,
        timezone: "Etc/UTC",
      },
    );

    try {
      // Health reads run only every fifteen minutes. Give transient pooler
      // failures a bounded recovery window inside this check-in, rather
      // than waiting a full heartbeat to discover the database recovered.
      // Retry only this read, never the work performed by the schedulers.
      // Wrapped transient connection failures get two spaced retries; schema
      // and permission errors fail immediately. Exhaustion still alerts.
      const result = await withRetry(
        () =>
          db.execute<SchedulerRunRow>(sql`
          SELECT name, last_run_at, last_success_at, expected_interval_ms
          FROM scheduler_runs
          WHERE expected_interval_ms IS NOT NULL
        `),
        {
          label: "scheduler-heartbeat: read scheduler health",
        },
      );

      diagnosticStage = "health_evaluation_failed";
      const now = Date.now();
      const staleCandidates: Array<{
        name: string;
        overdueMs: number;
        remainingConfirmationMs: number;
      }> = [];
      const stale: Array<{ name: string; overdueMs: number }> = [];
      for (const row of result.rows) {
        const expectedMs = row.expected_interval_ms;
        if (!expectedMs) continue;
        // Anchor on whichever of last_run_at / last_success_at is more
        // recent, but only trust a claim (last_run_at) newer than
        // last_success_at as "alive" while it's still younger than
        // STUCK_CLAIM_THRESHOLD_MS.
        //
        // claimScheduledTaskRun() advances last_run_at the instant a claim is
        // granted — BEFORE the task's own work (Sentry/AI/API calls, DB
        // writes) starts. A task that's overdue on cold boot gets claimed at
        // its own STARTUP_DELAY_MS, but its real work can legitimately take
        // longer than the ~1 minute of margin between that delay and this
        // heartbeat's own FIRST_CHECK_DELAY_MS. Reading only last_success_at
        // in that window sees the OLD success timestamp and reports a false
        // "gone silent" for a task that is actively mid-run — confirmed
        // against production as the cause of sustained 2026-08 overnight
        // "gone silent" streaks tracking the platform's autoscale
        // restart/cold-start cadence: every restart re-triggers the same
        // startup race, one heartbeat check-in at a time.
        //
        // Once a claim is older than STUCK_CLAIM_THRESHOLD_MS without a
        // matching success, it stops counting as "alive" — a task that keeps
        // getting re-claimed (crash-recovery arm) but never once succeeds
        // must still age out via the stale last_success_at, or a genuinely
        // broken task would look healthy forever.
        const runMs = new Date(row.last_run_at).getTime();
        const successMs =
          row.last_success_at != null
            ? new Date(row.last_success_at).getTime()
            : null;
        const claimIsFreshAndUnconfirmed =
          runMs > (successMs ?? -Infinity) &&
          now - runMs < STUCK_CLAIM_THRESHOLD_MS;
        const anchorMs = claimIsFreshAndUnconfirmed
          ? runMs
          : (successMs ?? runMs);
        const toleranceMs = Math.max(15 * 60 * 1000, expectedMs / 2);
        const ageMs = now - anchorMs;
        const candidateThresholdMs = expectedMs + toleranceMs;
        const confirmedThresholdMs =
          candidateThresholdMs + HEARTBEAT_INTERVAL_MS;
        if (ageMs > candidateThresholdMs) {
          const confirmed = ageMs > confirmedThresholdMs;
          // Arrays of objects in the aggregate log are not reliably retained
          // as searchable Sentry attributes. Emit one scalar-only record per
          // job, with its name in the message as well as the attributes.
          const diagnostic = {
            checkInId,
            taskName: row.name,
            diagnosticStage: confirmed
              ? "confirmed_stale"
              : "awaiting_confirmation",
            lastRunAt: new Date(runMs).toISOString(),
            lastSuccessAt:
              successMs === null ? "never" : new Date(successMs).toISOString(),
            anchorSource:
              claimIsFreshAndUnconfirmed || successMs === null
                ? "last_run_at"
                : "last_success_at",
            expectedIntervalMs: expectedMs,
            toleranceMs,
            ageMs,
            overdueMs: ageMs - expectedMs,
            remainingConfirmationMs: Math.max(0, confirmedThresholdMs - ageMs),
          };
          const message = `scheduler-heartbeat: task "${row.name}" ${confirmed ? "confirmed overdue" : "awaiting confirmation"} (${Math.round(diagnostic.overdueMs / 60_000)} minutes past its expected interval)`;
          if (confirmed) {
            logger.error(diagnostic, message);
          } else {
            logger.warn(diagnostic, message);
          }
        }
        if (ageMs > confirmedThresholdMs) {
          stale.push({ name: row.name, overdueMs: ageMs - expectedMs });
        } else if (ageMs > candidateThresholdMs) {
          staleCandidates.push({
            name: row.name,
            overdueMs: ageMs - expectedMs,
            remainingConfirmationMs: confirmedThresholdMs - ageMs,
          });
        }
      }

      if (staleCandidates.length > 0) {
        logger.warn(
          {
            checkInId,
            staleCandidates,
            candidateTaskCount: staleCandidates.length,
            candidateTaskNames: staleCandidates
              .map((task) => task.name)
              .join(", "),
          },
          "scheduler-heartbeat: scheduled tasks are beyond tolerance but awaiting one more heartbeat before alerting",
        );
      }

      if (stale.length > 0) {
        logger.error(
          {
            checkInId,
            diagnosticStage: "tasks_overdue",
            stale,
            staleTaskCount: stale.length,
            staleTaskNames: stale.map((task) => task.name).join(", "),
          },
          "scheduler-heartbeat: one or more scheduled tasks have gone silent",
        );
        Sentry.captureCheckIn({
          checkInId,
          monitorSlug: HEARTBEAT_MONITOR_SLUG,
          status: "error",
        });
      } else {
        logger.info(
          { checkInId, diagnosticStage: "health_verified" },
          "scheduler-heartbeat: scheduler health verified",
        );
        Sentry.captureCheckIn({
          checkInId,
          monitorSlug: HEARTBEAT_MONITOR_SLUG,
          status: "ok",
        });
      }
    } catch (err) {
      logger.warn(
        { err, checkInId, diagnosticStage },
        "scheduler-heartbeat: failed to evaluate scheduler health — reporting error check-in",
      );
      Sentry.captureCheckIn({
        checkInId,
        monitorSlug: HEARTBEAT_MONITOR_SLUG,
        status: "error",
      });
    }
  };

  logger.info(
    {
      intervalMinutes: HEARTBEAT_INTERVAL_MS / 60_000,
      firstCheckDelayMs: FIRST_CHECK_DELAY_MS,
    },
    "scheduler-heartbeat: started (single shared Sentry Cron Monitor for all schedulers)",
  );
  startupTimeout = setTimeout(() => {
    startupTimeout = null;
    if (stopped) return;
    void run();
    // Start the recurring cadence from the first real observation, not from
    // process startup. FIRST_CHECK_DELAY_MS is shorter than the heartbeat
    // interval; anchoring setInterval at startup would make the next check
    // arrive only 12 minutes after the three-minute startup check, violating
    // the full confirmation window used by the staleness threshold above.
    interval = setInterval(() => void run(), HEARTBEAT_INTERVAL_MS);
    interval.unref();
  }, FIRST_CHECK_DELAY_MS);

  return () => {
    stopped = true;
    if (startupTimeout !== null) {
      clearTimeout(startupTimeout);
      startupTimeout = null;
    }
    if (interval !== null) {
      clearInterval(interval);
      interval = null;
    }
  };
}
