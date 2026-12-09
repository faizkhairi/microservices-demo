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
    // volumeThreshold: 3, errorThresholdPercentage: 50 - three straight
    // failures is enough for opossum to trip the breaker open.
    await service.fire('task-service', failingAction);
    await service.fire('task-service', failingAction);
    const thirdResult = await service.fire('task-service', failingAction);

    const [state] = service.getStates();
    expect(state.name).toBe('task-service');
    expect(state.state).toBe('open');

    // Once open, fire() resolves with a 503 fallback instead of throwing.
    expect(thirdResult).toEqual({
      status: 503,
      data: expect.objectContaining({
        statusCode: 503,
        circuit: 'open',
        message: expect.stringContaining('task-service'),
      }),
    });

    // While open, fire() short-circuits to the fallback without invoking the
    // action at all, regardless of what action is passed for this name.
    const fourthResult = await service.fire('task-service', succeedingAction);
    expect(fourthResult).toEqual(
      expect.objectContaining({ status: 503 }),
    );
    expect(service.getStates()[0].stats.rejects).toBe(1);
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

    await service.fire('search-service', flakyAction);
    await service.fire('search-service', flakyAction);
    await service.fire('search-service', flakyAction);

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
