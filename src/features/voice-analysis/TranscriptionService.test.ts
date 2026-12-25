import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TranscriptionService } from './TranscriptionService';

class FakeRecognition {
  static instances: FakeRecognition[] = [];
  /** Overridden per-test to simulate start() throwing. */
  static onStartCall: (instance: FakeRecognition) => void = () => {};

  continuous = false;
  interimResults = false;
  lang = '';
  startCalls = 0;
  stopCalls = 0;
  abortCalls = 0;

  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  onstart: (() => void) | null = null;

  constructor() {
    FakeRecognition.instances.push(this);
  }

  start() {
    this.startCalls++;
    FakeRecognition.onStartCall(this);
  }

  stop() {
    this.stopCalls++;
  }

  abort() {
    this.abortCalls++;
  }

  /** Simulate the browser acknowledging the start. */
  fireStart() {
    this.onstart?.();
  }

  /** Simulate a final result arriving from the recognition service. */
  fireFinalResult(transcript: string) {
    this.onresult?.({
      resultIndex: 0,
      results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript, confidence: 1 } } },
    });
  }
}

const MAX_BACKOFF_MS = 60_000;

function latest() {
  return FakeRecognition.instances[FakeRecognition.instances.length - 1];
}

/** The structured context object of the last log line matching `needle`. */
function lastLogContext(
  logFn: typeof console.warn | typeof console.error,
  needle: string
): Record<string, number | string> | undefined {
  const line = vi
    .mocked(logFn)
    .mock.calls.map((call) => String(call[0]))
    .filter((message) => message.includes(needle))
    .pop();
  if (line === undefined) return undefined;
  const contextStart = line.indexOf('{');
  return contextStart === -1 ? undefined : JSON.parse(line.slice(contextStart));
}

describe('TranscriptionService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRecognition.instances = [];
    FakeRecognition.onStartCall = () => {};
    vi.stubGlobal('window', { SpeechRecognition: FakeRecognition });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not re-open recognition when destroy() lands during a retry backoff', async () => {
    FakeRecognition.onStartCall = () => {
      throw new Error('InvalidStateError');
    };

    const service = new TranscriptionService();
    service.start();
    expect(FakeRecognition.instances).toHaveLength(1);

    // Component unmounts while the first retry is still sleeping.
    service.destroy();
    const instancesAtDestroy = FakeRecognition.instances.length;

    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);

    expect(FakeRecognition.instances).toHaveLength(instancesAtDestroy);
    expect(FakeRecognition.instances.every((r) => r.startCalls === 1)).toBe(true);
  });

  it('does not restart from a stale onend after stop()', () => {
    const service = new TranscriptionService();
    service.start();
    const stale = latest();
    stale.fireStart();

    service.stop();
    service.start();
    latest().fireStart();

    // The browser delivers onend for the instance abandoned by stop().
    stale.onend?.();

    expect(stale.startCalls).toBe(1);
    expect(FakeRecognition.instances).toHaveLength(2);
  });

  it('runs a single retry loop when start() is called twice during the backoff gap', async () => {
    FakeRecognition.onStartCall = () => {
      throw new Error('InvalidStateError');
    };

    const service = new TranscriptionService();
    service.start();
    service.start();

    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);

    // maxRetries (3) + the initial attempt, from one loop rather than two.
    expect(FakeRecognition.instances).toHaveLength(4);
  });

  it('retries a transient network error and reports it only once the budget is spent', async () => {
    const events: Array<{ type: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().fireStart();

    const failWithNetwork = async () => {
      const recognition = latest();
      recognition.onerror?.({ error: 'network' });
      recognition.onend?.();
      await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
    };

    await failWithNetwork();
    expect(FakeRecognition.instances).toHaveLength(2);
    expect(latest().startCalls).toBe(1);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);

    await failWithNetwork();
    await failWithNetwork();
    expect(FakeRecognition.instances).toHaveLength(4);

    await failWithNetwork();
    expect(FakeRecognition.instances).toHaveLength(4);
    expect(events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', error: 'network' }]);
  });

  it('surfaces mic-unavailable errors immediately without retrying', () => {
    const events: Array<{ type: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().onerror?.({ error: 'audio-capture' });

    expect(events).toContainEqual({ type: 'error', error: 'audio-capture' });
  });

  it('ignores no-speech and aborted without logging an error', () => {
    const events: Array<{ type: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().onerror?.({ error: 'no-speech' });
    latest().onerror?.({ error: 'aborted' });

    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('emits a user-facing message when the start retries are exhausted', async () => {
    FakeRecognition.onStartCall = () => {
      throw new Error('InvalidStateError');
    };

    const events: Array<{ type: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);

    expect(events).toContainEqual({ type: 'error', error: 'Failed to start speech recognition' });
    expect(events.some((e) => (e.error ?? '').includes('start_speech_recognition'))).toBe(false);
  });

  it('aborts the abandoned instance when the restart from onend throws', async () => {
    const events: Array<{ type: string; text?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    const orphan = latest();
    orphan.fireStart();

    // Only the in-place restart throws; the instance built by the retry is fine.
    // A synchronous throw means the recognition is still active, so it is still
    // holding the mic and still wired to its handlers.
    FakeRecognition.onStartCall = (instance) => {
      if (instance === orphan) throw new Error('InvalidStateError');
    };
    orphan.onend?.();

    expect(orphan.abortCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
    const live = latest();
    expect(live).not.toBe(orphan);
    live.fireStart();

    // Late events from the orphan must not reach consumers...
    orphan.fireFinalResult('ghost');
    live.fireFinalResult('real');
    expect(events.filter((e) => e.type === 'segment').map((e) => e.text)).toEqual(['real']);

    // ...and its onend must not spawn a second restart loop.
    orphan.onend?.();
    expect(FakeRecognition.instances).toHaveLength(2);
  });

  it('does not let onstart refill the retry budget before the service responds', async () => {
    const events: Array<{ type: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();

    // Chrome opens the mic (onstart) and only then discovers it cannot reach the
    // recognition endpoint, so every attempt fires onstart before failing.
    const failAfterStart = async () => {
      const recognition = latest();
      recognition.fireStart();
      recognition.onerror?.({ error: 'network' });
      recognition.onend?.();
      await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
    };

    await failAfterStart();
    await failAfterStart();
    await failAfterStart();
    expect(FakeRecognition.instances).toHaveLength(4);

    await failAfterStart();
    expect(FakeRecognition.instances).toHaveLength(4);
    expect(events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', error: 'network' }]);
  });

  it('refills the retry budget after a session that produced results', async () => {
    const events: Array<{ type: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    const failWithNetwork = async () => {
      const recognition = latest();
      recognition.onerror?.({ error: 'network' });
      recognition.onend?.();
      await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS);
    };

    service.start();
    latest().fireStart();
    await failWithNetwork();

    // The retry connects and transcribes, which proves the service is reachable.
    latest().fireStart();
    latest().fireFinalResult('hello');
    await failWithNetwork();

    // Budget is back to full: three more retries before consumers hear about it.
    await failWithNetwork();
    await failWithNetwork();
    expect(events.filter((e) => e.type === 'error')).toHaveLength(0);

    await failWithNetwork();
    expect(FakeRecognition.instances).toHaveLength(5);
    expect(events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', error: 'network' }]);
  });

  it('reports a totalTimeMs that spans every attempt and backoff in the sequence', async () => {
    // No jitter, so the backoffs are exactly 500 + 1000 + 2000 = 3500ms.
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const service = new TranscriptionService();
    service.start();

    // Each attempt fails the instant it is made, so the whole 3500ms is backoff.
    const failInstantly = async (backoffMs: number) => {
      const recognition = latest();
      recognition.onerror?.({ error: 'network' });
      recognition.onend?.();
      await vi.advanceTimersByTimeAsync(backoffMs);
    };

    await failInstantly(500);
    await failInstantly(1000);
    await failInstantly(2000);
    await failInstantly(0);

    expect(FakeRecognition.instances).toHaveLength(4);
    expect(lastLogContext(console.error, 'failed after 4 attempts')).toEqual({
      error: 'network',
      totalTimeMs: 3500,
      maxRetries: 3,
    });
  });

  it('measures totalTimeMs from the refill when a healthy session resets the budget', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const service = new TranscriptionService();
    service.start();

    // A long, working session: it must not be counted against the retry
    // sequence that a later burst of failures exhausts.
    latest().fireStart();
    latest().fireFinalResult('hello');
    await vi.advanceTimersByTimeAsync(600_000);
    latest().onend?.();

    const failInstantly = async (backoffMs: number) => {
      const recognition = latest();
      recognition.onerror?.({ error: 'network' });
      recognition.onend?.();
      await vi.advanceTimersByTimeAsync(backoffMs);
    };

    await failInstantly(500);
    await failInstantly(1000);
    await failInstantly(2000);
    await failInstantly(0);

    expect(lastLogContext(console.error, 'failed after 4 attempts')?.totalTimeMs).toBe(3500);
  });

  it('scopes the transient-error elapsed time to the current session, not the whole call', async () => {
    const service = new TranscriptionService();
    service.start();
    latest().fireStart();

    // Half an hour of normal use, punctuated by Chrome's silence auto-restart,
    // which re-opens the session without going through launch().
    await vi.advanceTimersByTimeAsync(1_800_000);
    latest().onend?.();

    await vi.advanceTimersByTimeAsync(100);
    latest().onerror?.({ error: 'network' });

    expect(lastLogContext(console.warn, 'Transient speech recognition error')).toEqual({
      error: 'network',
      msSinceAttemptStart: 100,
    });
  });

  it('emits an error and keeps listening when onresult receives a malformed event', () => {
    const events: Array<{ type: string; text?: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().fireStart();

    latest().onresult?.({});
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);

    // The service keeps working afterwards; a bad event doesn't kill the session.
    latest().fireFinalResult('hello');
    expect(events.filter((e) => e.type === 'segment').map((e) => e.text)).toEqual(['hello']);
  });

  it('treats a NaN resultIndex as malformed instead of silently processing nothing', () => {
    const events: Array<{ type: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().fireStart();

    latest().onresult?.({ resultIndex: NaN, results: { length: 1 } });

    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'segment')).toHaveLength(0);
  });

  it('skips a malformed result but still emits valid sibling results in the same event', () => {
    const events: Array<{ type: string; text?: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().fireStart();

    // Index 0 is missing `isFinal`; index 1 is a valid final result.
    latest().onresult?.({
      resultIndex: 0,
      results: {
        length: 2,
        0: { length: 1, 0: { transcript: 'bad', confidence: 1 } },
        1: { isFinal: true, length: 1, 0: { transcript: 'good', confidence: 1 } },
      },
    });

    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'segment').map((e) => e.text)).toEqual(['good']);
  });

  it('emits an error (and keeps processing siblings) when results[i] is missing entirely', () => {
    const events: Array<{ type: string; text?: string; error?: string }> = [];
    const service = new TranscriptionService();
    service.on((event) => events.push(event));

    service.start();
    latest().fireStart();

    // Index 0 is absent from the sparse array; index 1 is a valid final result.
    latest().onresult?.({
      resultIndex: 0,
      results: {
        length: 2,
        1: { isFinal: true, length: 1, 0: { transcript: 'good', confidence: 1 } },
      },
    });

    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'segment').map((e) => e.text)).toEqual(['good']);
  });

  it('does not mislabel a listener exception as a malformed transcription result', () => {
    const service = new TranscriptionService();
    service.on((event) => {
      if (event.type === 'segment') throw new Error('consumer bug');
    });

    service.start();
    latest().fireStart();

    expect(() => latest().fireFinalResult('hello')).toThrow('consumer bug');
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining('Malformed transcription result')
    );
  });

  it('allows a fresh start() after stop()', () => {
    const service = new TranscriptionService();
    service.start();
    latest().fireStart();
    service.stop();

    service.start();
    latest().fireStart();

    expect(FakeRecognition.instances).toHaveLength(2);
    expect(latest().startCalls).toBe(1);
  });
});
