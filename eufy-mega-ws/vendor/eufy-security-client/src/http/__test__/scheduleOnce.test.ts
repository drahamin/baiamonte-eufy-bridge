import { scheduleOnce } from "../scheduleOnce";

const DAY = 86_400_000;

describe("scheduleOnce", () => {
  beforeEach(() => jest.useFakeTimers({ now: 1_800_000_000_000 }));
  afterEach(() => jest.useRealTimers());

  it("runs once at the requested time", async () => {
    const task = jest.fn();
    scheduleOnce(new Date(Date.now() + 5000), task);
    jest.advanceTimersByTime(4999);
    expect(task).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("waits through delays longer than one Node timer allows", async () => {
    const task = jest.fn();
    scheduleOnce(new Date(Date.now() + 40 * DAY), task);
    await jest.advanceTimersByTimeAsync(40 * DAY - 1);
    expect(task).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("never runs a date that is not in the future", () => {
    const task = jest.fn();
    expect(scheduleOnce(new Date(Date.now() - 1), task)).toBeUndefined();
    expect(scheduleOnce(new Date(Date.now()), task)).toBeUndefined();
    expect(scheduleOnce(new Date(NaN), task)).toBeUndefined();
    jest.advanceTimersByTime(DAY);
    expect(task).not.toHaveBeenCalled();
  });

  it("can be cancelled, including between chained timers", async () => {
    const task = jest.fn();
    const timer = scheduleOnce(new Date(Date.now() + 40 * DAY), task);
    await jest.advanceTimersByTimeAsync(30 * DAY);
    timer?.cancel();
    await jest.advanceTimersByTimeAsync(20 * DAY);
    expect(task).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
