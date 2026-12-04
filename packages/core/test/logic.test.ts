import { describe, expect, it } from "vitest";
import { applySignal, checkDeadline, displayStatus, heartbeatDeadline, jobOutcome, wakeTime, type MonitorState } from "../src/engine/logic";

const T = Date.UTC(2026, 11, 4, 12, 0, 0);
const hb = (p: Partial<MonitorState> = {}): MonitorState => ({
  kind: "heartbeat", status: "new", suspendedReason: null, schedule: { kind: "period", periodSec: 600 }, graceSec: 60,
  lastPingAt: null, lastStartAt: null, nextDueAt: null, consecutiveFailures: 0, maxRuntimeSec: null, failureThreshold: 1, retryAt: null, ...p,
});

describe("heartbeat state machine", () => {
  it("new monitors have no deadline until the first ping", () => {
    expect(heartbeatDeadline(hb())).toBeNull();
    expect(displayStatus(hb(), T)).toBe("new");
  });
  it("success sets up and the next deadline", () => {
    const s = applySignal(hb(), { type: "success" }, T);
    expect(s.patch.status).toBe("up");
    expect(s.patch.nextDueAt).toBe(T + 600_000);
    expect(s.transition).toBeNull();
    expect(heartbeatDeadline({ ...hb(), ...s.patch } as MonitorState)).toBe(T + 660_000);
  });
  it("late inside grace, down after grace", () => {
    const m = hb({ status: "up", lastPingAt: T, nextDueAt: T + 600_000 });
    expect(displayStatus(m, T + 610_000)).toBe("late");
    expect(checkDeadline(m, T + 659_000)).toBeNull();
    const d = checkDeadline(m, T + 660_000)!;
    expect(d.transition).toBe("down");
    expect(d.reason).toMatch(/No ping received/);
  });
  it("start → success measures duration; start without finish times out", () => {
    const started = applySignal(hb({ status: "up", lastPingAt: T - 1000, nextDueAt: T + 600_000 }), { type: "start" }, T);
    const m = { ...hb({ status: "up", lastPingAt: T - 1000, nextDueAt: T + 600_000 }), ...started.patch } as MonitorState;
    expect(displayStatus(m, T + 1000)).toBe("running");
    expect(heartbeatDeadline(m)).toBe(T + 60_000);
    const done = applySignal(m, { type: "success" }, T + 42_000);
    expect(done.patch.lastDurationMs).toBe(42_000);
    const timeout = checkDeadline(m, T + 60_000)!;
    expect(timeout.reason).toMatch(/did not finish within 60 s/);
  });
  it("maxRuntime extends the running deadline", () => {
    const m = hb({ status: "up", lastPingAt: T - 1000, nextDueAt: T + 9e6, lastStartAt: T, maxRuntimeSec: 3600 });
    expect(heartbeatDeadline(m)).toBe(T + 3_600_000);
  });
  it("fail goes down immediately at threshold 1, recovery transitions up", () => {
    const f = applySignal(hb({ status: "up" }), { type: "fail", exitCode: 2 }, T);
    expect(f.transition).toBe("down");
    expect(f.reason).toMatch(/exit code 2/);
    const down = { ...hb(), ...f.patch } as MonitorState;
    expect(heartbeatDeadline(down)).toBeNull();
    expect(applySignal(down, { type: "success" }, T + 1).transition).toBe("up");
  });
  it("failure threshold waits for N consecutive failures", () => {
    let m = hb({ status: "up", failureThreshold: 3 });
    for (let i = 1; i <= 3; i++) {
      const s = applySignal(m, { type: "fail" }, T + i);
      expect(s.transition).toBe(i === 3 ? "down" : null);
      m = { ...m, ...s.patch } as MonitorState;
    }
  });
  it("a ping revives a paused monitor; suspended monitors have no wake", () => {
    expect(applySignal(hb({ status: "paused" }), { type: "success" }, T).patch.status).toBe("up");
    expect(wakeTime(hb({ status: "up", nextDueAt: T, suspendedReason: "limit" }))).toBeNull();
    expect(displayStatus(hb({ suspendedReason: "limit" }), T)).toBe("suspended");
  });
});

describe("job outcomes", () => {
  const job = (p: Partial<MonitorState> = {}) => hb({ kind: "job", status: "up", nextDueAt: T, ...p });
  it("success clears failures and recovers", () => {
    const r = jobOutcome(job({ status: "down", consecutiveFailures: 3 }), true, T, 0, 2, 30, "");
    expect(r.transition).toBe("up");
    expect(r.patch.consecutiveFailures).toBe(0);
  });
  it("failures retry with exponential backoff before counting", () => {
    const r0 = jobOutcome(job(), false, T, 0, 2, 30, "HTTP 500");
    expect(r0.retry).toBe(true);
    expect(r0.patch.retryAt).toBe(T + 30_000);
    const r1 = jobOutcome(job(), false, T, 1, 2, 30, "HTTP 500");
    expect(r1.patch.retryAt).toBe(T + 60_000);
    const r2 = jobOutcome(job(), false, T, 2, 2, 30, "HTTP 500");
    expect(r2.retry).toBe(false);
    expect(r2.transition).toBe("down");
    expect(r2.reason).toMatch(/after 2 retries/);
  });
  it("job wake is the earlier of next run and retry", () => {
    expect(wakeTime(job({ nextDueAt: T + 100, retryAt: T + 50 }))).toBe(T + 50);
  });
});
