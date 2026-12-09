import { Logger } from '@nestjs/common';
import { CircuitBreakerService } from './circuit-breaker.service';

describe('CircuitBreakerService', () => {
  let service: CircuitBreakerService;

  beforeEach(() => {
    service = new CircuitBreakerService();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const failingAction = () => Promise.reject(new Error('downstream is down'));
  const succeedingAction = () => Promise.resolve({ ok: true });

  it('stays closed and returns real results while the action succeeds', async () => {
    const result = await service.fire('user-service', succeedingAction);

    expect(result).toEqual({ ok: true });
    expect(service.getStates()).toEqual([
      expect.objectContaining({ name: 'user-service', state: 'closed' }),
    ]);
  });

  it('opens the circuit after repeated failures and serves the fallback', async () => {
    // volumeThreshold: 10, errorThresholdPercentage: 50 - ten straight
    // failures is enough for opossum to trip the breaker open.
    let lastResult: unknown;
    for (let i = 0; i < 10; i++) {
      lastResult = await service.fire('task-service', failingAction);
    }

    const [state] = service.getStates();
    expect(state.name).toBe('task-service');
    expect(state.state).toBe('open');

    // Once open, fire() resolves with a 503 fallback instead of throwing.
    expect(lastResult).toEqual({
      status: 503,
      data: expect.objectContaining({
        statusCode: 503,
        circuit: 'open',
        message: expect.stringContaining('task-service'),
      }),
      // resetTimeout is 30 s: when the breaker will let a probe through.
      retryAfter: '30',
    });

    // While open, fire() short-circuits to the fallback without invoking the
    // action at all, regardless of what action is passed for this name.
    const rejectedResult = await service.fire('task-service', succeedingAction);
    expect(rejectedResult).toEqual(
      expect.objectContaining({ status: 503 }),
    );
    expect(service.getStates()[0].stats.rejects).toBe(1);
  });

  it('stays closed when a handful of calls fail', async () => {
    for (let i = 0; i < 9; i++) {
      await service.fire('auth-service', failingAction);
    }

    expect(service.getStates()[0].state).toBe('closed');
  });

  it('uses the resetTimeout a breaker was created with for Retry-After and for the half-open probe', async () => {
    service.getOrCreate('slow-service', failingAction, { resetTimeout: 12_000 });

    let lastResult: unknown;
    for (let i = 0; i < 10; i++) {
      lastResult = await service.fire('slow-service', failingAction);
    }
    expect(lastResult).toEqual(expect.objectContaining({ status: 503, retryAfter: '12' }));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(await service.fire('slow-service', failingAction)).toEqual(
      expect.objectContaining({ retryAfter: '7' }),
    );

    await jest.advanceTimersByTimeAsync(7_001);
    expect(service.getStates()[0].state).toBe('halfOpen');
  });

  it('keeps the default reset time when an override sets resetTimeout to undefined', async () => {
    service.getOrCreate('odd-service', failingAction, { resetTimeout: undefined });

    let lastResult: unknown;
    for (let i = 0; i < 10; i++) {
      lastResult = await service.fire('odd-service', failingAction);
    }

    expect(lastResult).toEqual(expect.objectContaining({ status: 503, retryAfter: '30' }));
  });

  it('warns when overrides are passed for a breaker that already exists, and ignores them', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      service.getOrCreate('shared-service', succeedingAction);
      service.getOrCreate('shared-service', succeedingAction, { resetTimeout: 5_000 });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('shared-service'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('resetTimeout'));

      // No overrides, or only undefined ones, change nothing and say nothing.
      service.getOrCreate('shared-service', succeedingAction);
      service.getOrCreate('shared-service', succeedingAction, { resetTimeout: undefined });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('reuses the same breaker instance for repeated calls with the same name', async () => {
    await service.fire('notification-service', succeedingAction);
    await service.fire('notification-service', succeedingAction);

    expect(service.getStates()).toHaveLength(1);
    expect(service.getStates()[0].stats.fires).toBe(2);
  });

  it('moves to half-open after resetTimeout and closes again on a successful probe', async () => {
    // getOrCreate() binds the action to the breaker the first time a given
    // name is used - later fire() calls for that name replay the SAME
    // action, they do not swap it out. So recovery has to be modeled with a
    // single action whose behavior changes over time, not a different
    // function passed on the recovery call.
    let shouldFail = true;
    const flakyAction = () =>
      shouldFail ? Promise.reject(new Error('downstream is down')) : Promise.resolve({ ok: true });

    for (let i = 0; i < 10; i++) {
      await service.fire('search-service', flakyAction);
    }

    expect(service.getStates()[0].state).toBe('open');

    // The downstream service recovers before the breaker probes it again.
    shouldFail = false;

    // resetTimeout is 30s; advancing past it triggers opossum's half-open probe window.
    await jest.advanceTimersByTimeAsync(30_001);

    // The next call is let through as the half-open probe. A success closes the circuit.
    const probeResult = await service.fire('search-service', flakyAction);

    expect(probeResult).toEqual({ ok: true });
    expect(service.getStates()[0].state).toBe('closed');
  });
});
