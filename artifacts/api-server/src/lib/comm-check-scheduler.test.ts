import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPoolQuery = vi.hoisted(() => vi.fn());
const mockDbSelect = vi.hoisted(() => vi.fn());
const mockDbInsert = vi.hoisted(() => vi.fn());
const mockDbUpdate = vi.hoisted(() => vi.fn());
const mockDbDelete = vi.hoisted(() => vi.fn());
const mockSendSms = vi.hoisted(() => vi.fn());
const mockPostSlackMessage = vi.hoisted(() => vi.fn());
const mockOpenDmChannel = vi.hoisted(() => vi.fn());
const mockResendSend = vi.hoisted(() => vi.fn());
const mockInitiateOutboundCall = vi.hoisted(() => vi.fn());
const mockGetAllConfig = vi.hoisted(() => vi.fn());
const { mockReconcileOutboundCallOutcome, MockOutboundCallIndeterminateError } =
  vi.hoisted(() => ({
    mockReconcileOutboundCallOutcome: vi.fn(),
    MockOutboundCallIndeterminateError: class extends Error {},
  }));

vi.mock("@workspace/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@workspace/db")>();
  return {
    ...real,
    pool: { query: mockPoolQuery },
    db: {
      select: mockDbSelect,
      insert: mockDbInsert,
      update: mockDbUpdate,
      delete: mockDbDelete,
    },
  };
});

vi.mock("./sms", () => ({ sendSms: mockSendSms }));
vi.mock("./app-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./app-config")>()),
  getAllConfig: mockGetAllConfig,
  getConfig: vi.fn(
    async (
      _module: string,
      _key: string,
      fallback: string | number | boolean,
    ) => fallback,
  ),
}));
vi.mock("./slack", () => ({
  slackConfigured: vi.fn(() => true),
  openDmChannel: mockOpenDmChannel,
  postSlackMessage: mockPostSlackMessage,
}));
vi.mock("./calls", () => ({
  callsConfigured: vi.fn(() => true),
  initiateOutboundCall: mockInitiateOutboundCall,
  reconcileOutboundCallOutcome: mockReconcileOutboundCallOutcome,
  OutboundCallIndeterminateError: MockOutboundCallIndeterminateError,
}));
vi.mock("./logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mockResendSend };
  },
}));

import {
  getCommCheckScheduleDecision,
  runCommCheckSchedulerTick,
  runDailyCommCheck,
  runPhoneCommCheck,
  runChannelCheck,
  isFullCommCheckSuccessful,
} from "./comm-check-scheduler";
import { logger } from "./logger";

function installOwnerSelect(timezone = "Europe/Berlin") {
  mockDbSelect.mockImplementation((selection: Record<string, unknown>) => ({
    from: () => ({
      where: () => ({
        limit: async () =>
          "timezone" in selection
            ? [{ timezone }]
            : [
                {
                  id: 1,
                  email: "owner@example.test",
                  phoneNumber: "+491234",
                  slackUserId: "U123",
                },
              ],
      }),
    }),
  }));
}

type ChannelState =
  | "pending"
  | "sending"
  | "sent"
  | "verified"
  | "error"
  | "indeterminate"
  | "unexpected";

function installCommCheckLedger(
  initial?: Partial<Record<string, ChannelState>>,
  phoneNoClaimState?: ChannelState,
) {
  const state: Record<string, ChannelState> = {
    email: initial?.email ?? "pending",
    sms: initial?.sms ?? "pending",
    slack: initial?.slack ?? "pending",
    phone: initial?.phone ?? "pending",
  };
  const lease: Partial<Record<string, string>> = {};

  mockPoolQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes("INSERT INTO comm_checks")) {
      return { rowCount: 1, rows: [] };
    }
    const channel = (["email", "sms", "slack", "phone"] as const).find((name) =>
      sql.includes(`${name}_status`),
    );
    if (!channel) return { rowCount: 1, rows: [] };

    if (sql.includes("RETURNING check_date")) {
      // A fresh in-flight phone attempt is not reclaimable.  The production
      // query's stale-time predicate makes this the no-claim path.
      if (channel === "phone" && state.phone === "sending") {
        return { rowCount: 0, rows: [] };
      }
      // Some no-claim paths (for example a legacy/unexpected ledger value)
      // are deliberately represented by a failed conditional update.
      if (channel === "phone" && phoneNoClaimState) {
        state.phone = phoneNoClaimState;
        return { rowCount: 0, rows: [] };
      }
      if (
        state[channel] === "sent" ||
        state[channel] === "verified" ||
        state[channel] === "indeterminate"
      ) {
        return { rowCount: 0, rows: [] };
      }
      state[channel] = "sending";
      lease[channel] = String(params?.[1]);
      return { rowCount: 1, rows: [{ check_date: "2026-09-01" }] };
    }
    if (sql.includes("SELECT phone_status")) {
      return {
        rowCount: 1,
        rows: [{ phone_status: state.phone, phone_error: null }],
      };
    }
    const expectedLease = String(
      sql.includes(`SET ${channel}_status = 'error'`) ||
        sql.includes("phone_error = $3")
        ? params?.[2]
        : params?.[1],
    );
    if (
      sql.includes(`${channel}_status = 'sending'`) &&
      lease[channel] !== expectedLease
    ) {
      return { rowCount: 0, rows: [] };
    }
    if (sql.includes(`SET ${channel}_status = 'sent'`)) {
      state[channel] = "sent";
      delete lease[channel];
    } else if (sql.includes(`SET ${channel}_status = 'indeterminate'`)) {
      state[channel] = "indeterminate";
      delete lease[channel];
    } else if (sql.includes(`SET ${channel}_status = 'error'`)) {
      state[channel] = "error";
      delete lease[channel];
    }
    return { rowCount: 1, rows: [] };
  });

  return state;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RESEND_API_KEY = "test-resend-key";
  installOwnerSelect();
  mockResendSend.mockResolvedValue({ data: { id: "email-1" }, error: null });
  mockSendSms.mockResolvedValue(undefined);
  mockOpenDmChannel.mockResolvedValue("D123");
  mockPostSlackMessage.mockResolvedValue(undefined);
  mockInitiateOutboundCall.mockResolvedValue({ callId: "call-1" });
  mockReconcileOutboundCallOutcome.mockResolvedValue("answered");
});

describe("comm-check owner-local schedule decisions", () => {
  const schedule = {
    dailyTime: "09:30",
    dailyDays: "tue",
    phoneTime: "19:00",
    phoneDays: "tue",
  };

  it("uses the Europe/Berlin owner-local weekday and catches up after the configured time", () => {
    const before = getCommCheckScheduleDecision(
      new Date("2026-09-01T07:29:00.000Z"),
      "Europe/Berlin",
      schedule,
    );
    const after = getCommCheckScheduleDecision(
      new Date("2026-09-01T10:45:00.000Z"),
      "Europe/Berlin",
      schedule,
    );

    expect(before).toMatchObject({
      date: "2026-09-01",
      weekday: "tue",
      minuteOfDay: 9 * 60 + 29,
      dailyDue: false,
    });
    expect(after).toMatchObject({
      weekday: "tue",
      minuteOfDay: 12 * 60 + 45,
      dailyDue: true,
      phoneDue: false,
    });
    expect(
      getCommCheckScheduleDecision(
        new Date("2026-09-01T18:05:00.000Z"),
        "Europe/Berlin",
        schedule,
      ),
    ).toMatchObject({
      weekday: "tue",
      minuteOfDay: 20 * 60 + 5,
      dailyDue: true,
      phoneDue: true,
    });
  });

  it("remains owner-local and DST-safe across the Europe/Berlin spring boundary", () => {
    const decision = getCommCheckScheduleDecision(
      new Date("2026-03-29T07:30:00.000Z"),
      "Europe/Berlin",
      {
        ...schedule,
        dailyTime: "09:30",
        dailyDays: "sun",
      },
    );
    expect(decision).toMatchObject({
      date: "2026-03-29",
      weekday: "sun",
      minuteOfDay: 9 * 60 + 30,
      dailyDue: true,
    });
  });
});

describe("comm-check automatic schedule safeguards", () => {
  const savedRows = [
    { module: "comm_check", key: "daily_time", value: "08:30" },
    { module: "comm_check", key: "daily_days", value: "sun" },
    { module: "comm_check", key: "phone_time", value: "08:30" },
    { module: "comm_check", key: "phone_days", value: "sat" },
  ];

  function expectNoDispatch() {
    expect(mockPoolQuery).not.toHaveBeenCalled();
    expect(mockResendSend).not.toHaveBeenCalled();
    expect(mockSendSms).not.toHaveBeenCalled();
    expect(mockPostSlackMessage).not.toHaveBeenCalled();
    expect(mockInitiateOutboundCall).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    mockGetAllConfig.mockReset().mockResolvedValue(savedRows);
    installCommCheckLedger();
  });

  it("skips a failed settings read, logs safely, and retries settings on the next tick", async () => {
    mockGetAllConfig.mockRejectedValueOnce(new Error("database unavailable"));
    const now = new Date("2026-11-25T02:07:00Z");
    await expect(runCommCheckSchedulerTick(now)).resolves.toBeNull();
    expectNoDispatch();
    expect(logger.warn).toHaveBeenCalledWith(
      { reason: "schedule_unavailable_or_invalid", retryInMs: 300_000 },
      "comm-check: automatic checks skipped; saved schedule could not be verified",
    );
    await expect(runCommCheckSchedulerTick(now)).resolves.toMatchObject({
      weekday: "wed",
      dailyDue: false,
      phoneDue: false,
    });
    expect(mockGetAllConfig).toHaveBeenCalledTimes(2);
    expect(mockGetAllConfig).toHaveBeenCalledWith("comm_check");
    expectNoDispatch();
  });

  it("does not activate a missing schedule key when the real config reader bootstraps at startup", async () => {
    const actualConfig =
      await vi.importActual<typeof import("./app-config")>("./app-config");
    actualConfig.invalidateConfigCache();
    const rows = savedRows
      .filter((row) => row.key !== "daily_days")
      .map((row) => ({ ...row }));
    mockDbDelete.mockReturnValue({ where: async () => [] });
    mockDbInsert.mockReturnValue({
      values: (defaults: typeof rows) => ({
        onConflictDoNothing: async () => {
          for (const row of defaults) {
            if (
              !rows.some(
                (saved) => saved.module === row.module && saved.key === row.key,
              )
            ) {
              rows.push({ ...row });
            }
          }
        },
      }),
    });
    mockDbUpdate.mockReturnValue({
      set: () => ({ where: async () => [] }),
    });
    mockDbSelect.mockImplementation((selection?: Record<string, unknown>) => ({
      from: () => {
        if (selection && "timezone" in selection) {
          return {
            where: () => ({
              limit: async () => [{ timezone: "Europe/Berlin" }],
            }),
          };
        }
        const result = Promise.resolve(rows);
        return Object.assign(result, {
          where: async () => [],
          orderBy: async () => rows,
        });
      },
    }));
    mockGetAllConfig.mockImplementation(actualConfig.getAllConfig);

    await expect(
      runCommCheckSchedulerTick(new Date("2026-11-25T20:00:00Z")),
    ).resolves.toBeNull();
    expect(
      rows.find(
        (row) => row.module === "comm_check" && row.key === "daily_days",
      )?.value,
    ).toBe("");
    for (const saved of savedRows.filter((row) => row.key !== "daily_days")) {
      expect(
        rows.find((row) => row.module === saved.module && row.key === saved.key)
          ?.value,
      ).toBe(saved.value);
    }
    expect(mockDbInsert).toHaveBeenCalled();
    expectNoDispatch();
  });

  it.each(savedRows.map((row) => row.key))(
    "skips all automatic dispatch if %s is missing, even on a scheduled day",
    async (key) => {
      mockGetAllConfig.mockResolvedValue(
        savedRows.filter((row) => row.key !== key),
      );
      await expect(
        runCommCheckSchedulerTick(new Date("2026-11-22T08:00:00Z")),
      ).resolves.toBeNull();
      expectNoDispatch();
    },
  );

  it.each([
    ["daily_time", "25:00"],
    ["phone_time", "not a time"],
    ["daily_days", "sun,garbage"],
    ["phone_days", ""],
    ["daily_days", "sun,sun"],
  ])("skips invalid %s (%s) instead of using defaults", async (key, value) => {
    mockGetAllConfig.mockResolvedValue(
      savedRows.map((row) => (row.key === key ? { ...row, value } : row)),
    );
    await expect(
      runCommCheckSchedulerTick(new Date("2026-11-22T08:00:00Z")),
    ).resolves.toBeNull();
    expectNoDispatch();
  });

  it.each([
    "2026-11-23T20:00:00Z",
    "2026-11-24T20:00:00Z",
    "2026-11-25T20:00:00Z",
    "2026-11-26T20:00:00Z",
    "2026-11-27T20:00:00Z",
    "2026-11-21T07:29:00Z",
    "2026-11-22T07:29:00Z",
  ])("does not dispatch outside the saved days/times: %s", async (time) => {
    await expect(
      runCommCheckSchedulerTick(new Date(time)),
    ).resolves.toMatchObject({
      dailyDue: false,
      phoneDue: false,
    });
    expectNoDispatch();
  });

  it("keeps phone checks on Saturday only", async () => {
    await expect(
      runCommCheckSchedulerTick(new Date("2026-11-21T07:30:00Z")),
    ).resolves.toMatchObject({ dailyDue: false, phoneDue: true });
    expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1);
    expect(mockResendSend).not.toHaveBeenCalled();
    expect(mockSendSms).not.toHaveBeenCalled();
    expect(mockPostSlackMessage).not.toHaveBeenCalled();
  });

  it("resumes Sunday message checks after settings recover without placing a phone call", async () => {
    mockGetAllConfig.mockRejectedValueOnce(new Error("database unavailable"));
    const now = new Date("2026-11-22T07:30:00Z");
    await expect(runCommCheckSchedulerTick(now)).resolves.toBeNull();
    expectNoDispatch();
    await expect(runCommCheckSchedulerTick(now)).resolves.toMatchObject({
      dailyDue: true,
      phoneDue: false,
    });
    expect(mockResendSend).toHaveBeenCalledTimes(1);
    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect(mockPostSlackMessage).toHaveBeenCalledTimes(1);
    expect(mockInitiateOutboundCall).not.toHaveBeenCalled();
  });
});

describe("comm-check per-channel retries", () => {
  describe("full-run aggregate success", () => {
    const daily = { email: "sent", sms: "sent", slack: "sent" };

    it("rejects a mixed daily error even when the phone lane was sent", () => {
      expect(
        isFullCommCheckSuccessful(
          { ...daily, sms: "error: temporary outage" },
          { phone: "sent" },
        ),
      ).toBe(false);
    });

    it.each([
      ["sent", "sent"],
      ["already sent", "n/a"],
    ])("accepts all daily %s and phone %s", (dailyState, phoneState) => {
      expect(
        isFullCommCheckSuccessful(
          { email: dailyState, sms: dailyState, slack: dailyState },
          { phone: phoneState },
        ),
      ).toBe(true);
    });

    it.each(["unknown: outcome pending", "unknown: call pending"])(
      "rejects an indeterminate phone outcome (%s)",
      (phone) => {
        expect(isFullCommCheckSuccessful(daily, { phone })).toBe(false);
      },
    );

    it("rejects a phone lane that is still sending", () => {
      expect(isFullCommCheckSuccessful(daily, { phone: "sending" })).toBe(
        false,
      );
    });
  });

  it.each([
    ["answered", "sent"],
    ["voicemail", "sent"],
  ])("manual phone marks %s as sent", async (outcome, expected) => {
    const state = installCommCheckLedger();
    mockReconcileOutboundCallOutcome.mockResolvedValueOnce(outcome);
    const result = await runChannelCheck("phone");
    expect(result.result).toBe(expected);
    expect(state.phone).toBe("sent");
  });

  it.each(["no-answer", "error"])(
    "manual phone marks %s as retryable error",
    async (outcome) => {
      const state = installCommCheckLedger();
      mockReconcileOutboundCallOutcome.mockResolvedValueOnce(outcome);
      const result = await runChannelCheck("phone");
      expect(result.result).toMatch(/^error:/);
      expect(state.phone).toBe("error");
    },
  );

  it("manual phone keeps pending calls unknown and non-retryable", async () => {
    const state = installCommCheckLedger();
    mockReconcileOutboundCallOutcome.mockResolvedValueOnce("pending");
    const result = await runChannelCheck("phone");
    expect(result.result).toMatch(/^unknown:/);
    expect(state.phone).toBe("indeterminate");
    expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1);
  });

  it("scheduled phone times out as indeterminate and does not retry an existing indeterminate claim", async () => {
    vi.useFakeTimers();
    try {
      const state = installCommCheckLedger();
      const neverSettles = new Promise<never>(() => {});
      mockInitiateOutboundCall.mockReturnValueOnce(neverSettles);

      const firstRun = runPhoneCommCheck();
      await vi.waitFor(() =>
        expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1),
      );
      await vi.advanceTimersByTimeAsync(60_000);

      await expect(firstRun).resolves.toMatchObject({
        alreadySent: false,
        phone: expect.stringMatching(/^unknown:/),
      });
      expect(state.phone).toBe("indeterminate");
      expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1);

      await expect(runPhoneCommCheck()).resolves.toMatchObject({
        alreadySent: false,
        phone: expect.stringMatching(/^unknown:/),
      });
      expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("manual phone times out as unknown with one provider invocation", async () => {
    vi.useFakeTimers();
    try {
      installCommCheckLedger();
      const neverSettles = new Promise<never>(() => {});
      mockInitiateOutboundCall.mockReturnValueOnce(neverSettles);

      const manualRun = runChannelCheck("phone");
      await vi.waitFor(() =>
        expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1),
      );
      await vi.advanceTimersByTimeAsync(60_000);

      await expect(manualRun).resolves.toMatchObject({
        channel: "phone",
        result: expect.stringMatching(/^unknown:/),
      });
      expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles a late scheduled phone resolution exactly once with its pending context", async () => {
    vi.useFakeTimers();
    try {
      installCommCheckLedger();
      let resolveCall!: (result: {
        callId: string;
        pendingOutboundContext: { phoneNumber: string; pendingId: string };
      }) => void;
      const lateCall = new Promise<{
        callId: string;
        pendingOutboundContext: { phoneNumber: string; pendingId: string };
      }>((resolve) => {
        resolveCall = resolve;
      });
      mockInitiateOutboundCall.mockReturnValueOnce(lateCall);
      const pendingContext = {
        phoneNumber: "+491234",
        pendingId: "pending-late-1",
      };

      const scheduledRun = runPhoneCommCheck();
      await vi.waitFor(() =>
        expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(scheduledRun).resolves.toMatchObject({
        phone: expect.stringMatching(/^unknown:/),
      });

      resolveCall({
        callId: "late-call-1",
        pendingOutboundContext: pendingContext,
      });
      await Promise.resolve();
      await Promise.resolve();
      await vi.waitFor(() =>
        expect(mockReconcileOutboundCallOutcome).toHaveBeenCalledTimes(1),
      );
      expect(mockReconcileOutboundCallOutcome).toHaveBeenCalledWith(
        "late-call-1",
        pendingContext,
        { interactiveTimeoutMs: 30_000 },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("contains and logs a late scheduled phone rejection after timeout", async () => {
    vi.useFakeTimers();
    try {
      installCommCheckLedger();
      let rejectCall!: (reason: Error) => void;
      const lateError = new Error("late provider failure");
      const lateCall = new Promise<never>((_, reject) => {
        rejectCall = reject;
      });
      mockInitiateOutboundCall.mockReturnValueOnce(lateCall);

      const scheduledRun = runPhoneCommCheck();
      await vi.waitFor(() =>
        expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(scheduledRun).resolves.toMatchObject({
        phone: expect.stringMatching(/^unknown:/),
      });

      rejectCall(lateError);
      await Promise.resolve();
      await Promise.resolve();
      await vi.waitFor(() =>
        expect(logger.warn).toHaveBeenCalledWith(
          { err: lateError },
          "comm-check: late call creation failed",
        ),
      );
      expect(mockReconcileOutboundCallOutcome).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries only a failed channel and never duplicates confirmed successes", async () => {
    const state = installCommCheckLedger();
    mockSendSms.mockRejectedValueOnce(new Error("temporary SMS outage"));

    const first = await runDailyCommCheck();
    expect(first).toMatchObject({
      alreadyRan: false,
      email: "sent",
      sms: "error: temporary SMS outage",
      slack: "sent",
    });
    expect(state).toMatchObject({
      email: "sent",
      sms: "error",
      slack: "sent",
    });

    mockSendSms.mockResolvedValueOnce(undefined);
    const second = await runDailyCommCheck();
    expect(second).toMatchObject({
      alreadyRan: false,
      email: "already sent",
      sms: "sent",
      slack: "already sent",
    });
    expect(mockResendSend).toHaveBeenCalledTimes(1);
    expect(mockSendSms).toHaveBeenCalledTimes(2);
    expect(mockPostSlackMessage).toHaveBeenCalledTimes(1);

    const third = await runDailyCommCheck();
    expect(third.alreadyRan).toBe(true);
    expect(mockResendSend).toHaveBeenCalledTimes(1);
    expect(mockSendSms).toHaveBeenCalledTimes(2);
    expect(mockPostSlackMessage).toHaveBeenCalledTimes(1);
  });

  it("allows daily lanes to run when the phone lane already created the date row", async () => {
    installCommCheckLedger({ phone: "sent" });
    const result = await runDailyCommCheck();
    expect(result).toMatchObject({
      alreadyRan: false,
      email: "sent",
      sms: "sent",
      slack: "sent",
    });
  });

  it("uses a recoverable stale sending claim rather than consuming the day forever", async () => {
    installCommCheckLedger({ email: "sending" });
    await runDailyCommCheck();
    const emailClaim = mockPoolQuery.mock.calls.find(
      ([sql]) =>
        typeof sql === "string" &&
        sql.includes("email_status = 'sending'") &&
        sql.includes("RETURNING check_date"),
    );
    expect(emailClaim?.[0]).toContain(
      "email_sent_at < NOW() - INTERVAL '15 minutes'",
    );
  });

  it("retries a failed phone check but does not duplicate a confirmed call", async () => {
    installCommCheckLedger();
    mockInitiateOutboundCall.mockRejectedValueOnce(
      new Error("temporary phone outage"),
    );

    expect(await runPhoneCommCheck()).toMatchObject({
      alreadySent: false,
      phone: "error: temporary phone outage",
    });
    expect(await runPhoneCommCheck()).toMatchObject({
      alreadySent: false,
      phone: "sent",
    });
    expect(await runPhoneCommCheck()).toMatchObject({
      alreadySent: true,
      phone: "n/a",
    });
    expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(2);
    expect(mockInitiateOutboundCall).toHaveBeenLastCalledWith(
      expect.objectContaining({
        userId: 1,
        openingMessage: expect.stringContaining(
          "daily Batchelor App communications check",
        ),
        callScreeningIdentity: "Elaine from Batchelor App",
        callScreeningPurpose: "daily communications test",
      }),
    );
  });

  it.each([
    ["answered", "sent"],
    ["voicemail", "sent"],
    ["no-answer", "error"],
    ["error", "error"],
    ["pending", "indeterminate"],
  ])("scheduled phone records %s as %s", async (outcome, expected) => {
    const state = installCommCheckLedger();
    mockReconcileOutboundCallOutcome.mockResolvedValueOnce(outcome);
    const result = await runPhoneCommCheck();
    expect(result.phone).toMatch(new RegExp(`^(sent|error|unknown)`));
    expect(state.phone).toBe(expected);
  });

  it("does not reclaim an indeterminate provider acceptance", async () => {
    installCommCheckLedger();
    mockInitiateOutboundCall.mockRejectedValueOnce(
      new MockOutboundCallIndeterminateError("provider response lost"),
    );

    const first = await runPhoneCommCheck();
    expect(first).toMatchObject({
      alreadySent: false,
      phone: "unknown: provider response lost",
    });
    const second = await runPhoneCommCheck();
    expect(second).toMatchObject({
      alreadySent: false,
      phone: "unknown: outcome pending",
    });
    expect(mockInitiateOutboundCall).toHaveBeenCalledTimes(1);
  });

  it.each(["sent", "verified"] as const)(
    "does not call the provider for a confirmed %s phone ledger state",
    async (state) => {
      installCommCheckLedger({ phone: state });

      await expect(runPhoneCommCheck()).resolves.toMatchObject({
        alreadySent: true,
        phone: "n/a",
      });
      expect(mockInitiateOutboundCall).not.toHaveBeenCalled();
    },
  );

  it("does not call the provider when a fresh phone attempt is still sending", async () => {
    installCommCheckLedger({ phone: "sending" });

    await expect(runPhoneCommCheck()).resolves.toMatchObject({
      alreadySent: false,
      phone: "unknown: outcome pending",
    });
    expect(mockInitiateOutboundCall).not.toHaveBeenCalled();
  });

  it.each(["error", "unexpected"] as const)(
    "reports a no-claim %s phone ledger state without calling the provider",
    async (state) => {
      installCommCheckLedger(undefined, state);

      await expect(runPhoneCommCheck()).resolves.toMatchObject({
        alreadySent: false,
        phone: expect.stringMatching(/^error:/),
      });
      expect(mockInitiateOutboundCall).not.toHaveBeenCalled();
    },
  );

  it("does not let an expired worker overwrite a newer stale-reclaim attempt", async () => {
    const state = installCommCheckLedger();
    let rejectFirstSms!: (reason: Error) => void;
    const firstSms = new Promise<void>((_, reject) => {
      rejectFirstSms = reject;
    });
    mockSendSms
      .mockImplementationOnce(() => firstSms)
      .mockResolvedValueOnce(undefined);

    const firstRun = runDailyCommCheck();
    await vi.waitFor(() => expect(mockSendSms).toHaveBeenCalledTimes(1));

    // The stateful fake treats a second "sending" claim as a stale reclaim and
    // replaces the lease token, matching the SQL's timeout branch.
    const secondRun = runDailyCommCheck();
    await vi.waitFor(() => expect(mockSendSms).toHaveBeenCalledTimes(2));
    await secondRun;
    rejectFirstSms(new Error("old worker failed after its lease expired"));
    await firstRun;

    expect(state.sms).toBe("sent");
    await runDailyCommCheck();
    expect(mockSendSms).toHaveBeenCalledTimes(2);

    const smsTerminalUpdates = mockPoolQuery.mock.calls.filter(
      ([sql]) =>
        typeof sql === "string" &&
        sql.includes("sms_status = 'sending'") &&
        !sql.includes("RETURNING check_date"),
    );
    expect(smsTerminalUpdates).toHaveLength(2);
    expect(smsTerminalUpdates[0]?.[1]?.[1]).not.toBe(
      smsTerminalUpdates[1]?.[1]?.[2],
    );
  });
});
