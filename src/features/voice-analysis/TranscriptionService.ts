type TranscriptionEvent =
  | { type: 'segment'; text: string; startTime: number; endTime: number }
  | { type: 'interim'; text: string }
  | { type: 'error'; error: string }
  | { type: 'state-change'; state: 'listening' | 'stopped' };

type TranscriptionListener = (event: TranscriptionEvent) => void;

interface SpeechRecognitionEvent {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionResultList {
  length: number;
  item(index: number): SpeechRecognitionResult;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  item(index: number): SpeechRecognitionAlternative;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

interface SpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

interface SpeechRecognitionConstructor {
  new(): SpeechRecognition;
}

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  }
}

interface RetryConfig {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
}

// Transient service-side failures worth retrying. 'not-allowed' and
// 'audio-capture' are deliberately excluded: they mean the mic is unavailable
// (permission denied, or another app holds it during a phone call) and
// consumers surface them immediately rather than waiting out a backoff.
const RETRYABLE_ERRORS = new Set(['network', 'service-not-allowed']);

const START_FAILED_MESSAGE = 'Failed to start speech recognition';

// A session has to look genuinely healthy before it refills the retry budget.
// onstart fires when the microphone opens, which is *before* the round-trip to
// the recognition service that produces a 'network' error, so onstart alone is
// no evidence that anything works.
const HEALTHY_SESSION_MS = 5000;

export class TranscriptionService {
  readonly isSupported: boolean;
  private recognition: SpeechRecognition | null = null;
  private listeners: TranscriptionListener[] = [];
  private running = false;
  private shouldRestart = false;
  private segmentStartTime = 0;
  private retryConfig: RetryConfig = {
    maxRetries: 3,
    initialDelayMs: 500,
    maxDelayMs: 5000,
    backoffMultiplier: 2,
  };
  // Bumped by stop() so a pending backoff timer, or an event handler bound to an
  // instance we've abandoned, can tell it belongs to a dead session and bail out
  // instead of re-opening the microphone after stop()/destroy().
  private generation = 0;
  // Set from start() until onstart fires or the retry budget runs out. Guards the
  // re-entrancy window that `running` alone can't cover, since `running` is only
  // true once the browser has actually started listening.
  private starting = false;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRetryError: string | null = null;
  // Per-session health evidence, used to decide whether the session that just
  // ended earned a reset of the retry budget. Reset on every launch().
  private sessionStartedAt = 0;
  private sawResult = false;
  // Wall-clock start of the current retry sequence: set in start() and refilled
  // alongside the retry budget, so it spans every attempt *and* every backoff
  // gap rather than just the attempt that happened to fail last.
  private retrySequenceStartedAt = 0;
  // Wall-clock start of the current recognition session. Refreshed by launch()
  // and by the in-place auto-restart in onend, both of which open a new session.
  private attemptStartedAt = 0;

  constructor() {
    this.isSupported = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  on(listener: TranscriptionListener) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private emit(event: TranscriptionEvent) {
    this.listeners.forEach((l) => l(event));
  }

  private log(level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) {
    const timestamp = new Date().toISOString();
    const contextStr = context ? ` ${JSON.stringify(context)}` : '';
    const logMessage = `[TranscriptionService] [${timestamp}] [${level.toUpperCase()}] ${message}${contextStr}`;

    if (level === 'error') {
      console.error(logMessage);
    } else if (level === 'warn') {
      console.warn(logMessage);
    } else {
      console.log(logMessage);
    }
  }

  private calculateBackoffDelay(attempt: number): number {
    const exponentialDelay = this.retryConfig.initialDelayMs * Math.pow(
      this.retryConfig.backoffMultiplier,
      attempt
    );
    const cappedDelay = Math.min(exponentialDelay, this.retryConfig.maxDelayMs);
    const jitter = Math.random() * 0.1 * cappedDelay;
    return cappedDelay + jitter;
  }

  /** Returns an error message if the event is malformed, or null if it's valid. */
  private validateTranscriptionEvent(event: SpeechRecognitionEvent): string | null {
    if (!event || typeof event !== 'object') {
      return 'Transcription event is null or not an object';
    }
    if (!Number.isInteger(event.resultIndex) || event.resultIndex < 0) {
      return 'resultIndex is not a non-negative integer';
    }
    if (!event.results || typeof event.results.length !== 'number') {
      return 'results is missing or invalid';
    }
    if (event.resultIndex > event.results.length) {
      return 'resultIndex exceeds results length';
    }
    return null;
  }

  /** Returns an error message if the result is malformed, or null if it's valid. */
  private validateTranscriptionResult(result: SpeechRecognitionResult): string | null {
    if (!result || typeof result !== 'object') {
      return 'Result is null or not an object';
    }
    if (typeof result.isFinal !== 'boolean') {
      return 'isFinal is not a boolean';
    }
    if (typeof result.length !== 'number' || result.length === 0) {
      return 'Result has no alternatives';
    }
    const alternative = result[0];
    if (!alternative || typeof alternative !== 'object') {
      return 'Alternative is null or not an object';
    }
    if (typeof alternative.transcript !== 'string') {
      return 'transcript is not a string';
    }
    if (typeof alternative.confidence !== 'number') {
      return 'confidence is not a number';
    }
    return null;
  }

  start() {
    // `starting` covers the window between start() and onstart, including any
    // backoff gap, during which `running` is still false.
    if (!this.isSupported || this.running || this.starting) return;

    const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) return;

    this.starting = true;
    this.shouldRestart = true;
    this.retryAttempt = 0;
    this.pendingRetryError = null;
    this.retrySequenceStartedAt = Date.now();
    this.launch(SpeechRecognitionCtor);
  }

  private launch(SpeechRecognitionCtor: SpeechRecognitionConstructor) {
    const generation = this.generation;
    const recognition = new SpeechRecognitionCtor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    this.segmentStartTime = Date.now();
    this.sessionStartedAt = 0;
    this.sawResult = false;
    this.attemptStartedAt = Date.now();

    recognition.onstart = () => {
      if (generation !== this.generation) return;
      this.running = true;
      this.starting = false;
      this.sessionStartedAt = Date.now();
      this.pendingRetryError = null;
      this.log('info', 'Speech recognition started');
      this.emit({ type: 'state-change', state: 'listening' });
    };

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      if (generation !== this.generation) return;

      const eventError = this.validateTranscriptionEvent(event);
      if (eventError) {
        this.log('error', 'Malformed transcription event received', { error: eventError });
        this.emit({ type: 'error', error: eventError });
        return;
      }

      // The service answered, so this session is demonstrably working.
      this.sawResult = true;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const resultError = this.validateTranscriptionResult(result);
        if (resultError) {
          this.log('error', 'Malformed transcription result at index', { index: i, error: resultError });
          this.emit({ type: 'error', error: resultError });
          continue;
        }

        const alternative = result[0];
        if (!alternative || typeof alternative.transcript !== 'string') {
          const altError = 'Alternative missing or transcript field missing';
          this.log('error', 'Invalid transcript field in alternative', { index: i });
          this.emit({ type: 'error', error: altError });
          continue;
        }

        const text = alternative.transcript.trim();
        if (!text) continue;

        if (result.isFinal) {
          this.emit({
            type: 'segment',
            text,
            startTime: this.segmentStartTime,
            endTime: Date.now(),
          });
          this.segmentStartTime = Date.now();
        } else {
          this.emit({ type: 'interim', text });
        }
      }
    };

    recognition.onerror = (event: { error: string }) => {
      if (generation !== this.generation) return;

      if (event.error === 'no-speech' || event.error === 'aborted') {
        // Chrome emits these routinely during silence and on stop(); they are
        // part of normal operation, not failures.
        this.log('info', 'Speech recognition idle event', { error: event.error });
        return;
      }

      if (this.shouldRestart && RETRYABLE_ERRORS.has(event.error)) {
        // Handled by onend, which always follows onerror; retrying there keeps
        // the mic closed until the backoff has elapsed.
        // Not a timeout: how long this recognition session survived before the
        // service reported the fault. Short values mean it never connected.
        const msSinceAttemptStart = Date.now() - this.attemptStartedAt;
        this.log('warn', 'Transient speech recognition error', {
          error: event.error,
          msSinceAttemptStart,
        });
        this.pendingRetryError = event.error;
        return;
      }

      this.log('error', 'Speech recognition error', { error: event.error });
      this.emit({ type: 'error', error: event.error });
    };

    recognition.onend = () => {
      if (generation !== this.generation) return;

      if (this.sessionWasHealthy()) {
        this.retryAttempt = 0;
        // A refilled budget starts a fresh retry sequence, so the duration
        // reported on exhaustion covers only the failures that spent it.
        this.retrySequenceStartedAt = Date.now();
      }

      if (this.shouldRestart) {
        const retryError = this.pendingRetryError;
        if (retryError) {
          this.scheduleRetry(SpeechRecognitionCtor, retryError, retryError);
          return;
        }

        // Auto-restart: Chrome stops after ~60s of silence.
        // Keep this.running = true during the restart gap so a concurrent start()
        // call doesn't create a second recognition instance before onstart fires.
        this.log('info', 'Speech recognition ended, restarting');
        this.segmentStartTime = Date.now();
        // A new session opens here without going through launch(), so the
        // per-attempt clock has to be reset here too.
        this.attemptStartedAt = Date.now();
        try {
          recognition.start();
          return;
        } catch (error) {
          this.scheduleRetry(
            SpeechRecognitionCtor,
            error instanceof Error ? error.message : String(error),
            START_FAILED_MESSAGE
          );
          return;
        }
      }

      this.running = false;
      this.starting = false;
      this.log('info', 'Speech recognition stopped');
      this.emit({ type: 'state-change', state: 'stopped' });
    };

    this.recognition = recognition;

    try {
      recognition.start();
    } catch (error) {
      // A synchronous throw (InvalidStateError) means no onend will follow, so
      // the retry has to be scheduled from here.
      this.scheduleRetry(
        SpeechRecognitionCtor,
        error instanceof Error ? error.message : String(error),
        START_FAILED_MESSAGE
      );
    }
  }

  /**
   * A session only refills the retry budget if it produced a result or stayed up
   * long enough to have plausibly done so. Chrome fires onstart before the
   * service round-trip, so an offline browser would otherwise reset the counter
   * on every failure and reconnect forever at the initial delay.
   */
  private sessionWasHealthy(): boolean {
    if (this.sawResult) return true;
    return this.sessionStartedAt > 0 && Date.now() - this.sessionStartedAt >= HEALTHY_SESSION_MS;
  }

  /**
   * Drop the instance we're holding. A synchronous throw from start() means the
   * instance is *not* inactive (the spec only permits InvalidStateError in that
   * case), so it still holds the microphone and its handlers are still live.
   * Abort it rather than leaking it: stop() can no longer reach it once
   * this.recognition is cleared.
   */
  private discardRecognition() {
    const recognition = this.recognition;
    this.recognition = null;
    if (!recognition) return;

    try {
      recognition.abort();
    } catch (error) {
      this.log('warn', 'Error aborting abandoned speech recognition', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Re-launch recognition after a backoff. `reason` is for logs; `emitAs` is the
   * error string handed to consumers if the retry budget is exhausted.
   */
  private scheduleRetry(
    SpeechRecognitionCtor: SpeechRecognitionConstructor,
    reason: string,
    emitAs: string
  ) {
    if (!this.shouldRestart) return;

    // Bump first so the abandoned instance's handlers - including the onend that
    // would otherwise spawn a second, parallel restart loop, and the onresult
    // that would duplicate every segment - are recognised as stale.
    this.generation++;
    this.discardRecognition();

    const attemptsMade = this.retryAttempt + 1;
    if (this.retryAttempt >= this.retryConfig.maxRetries) {
      const totalTimeMs = Date.now() - this.retrySequenceStartedAt;
      this.log('error', `Speech recognition failed after ${attemptsMade} attempts`, {
        error: reason,
        totalTimeMs,
        maxRetries: this.retryConfig.maxRetries,
      });
      this.shouldRestart = false;
      this.starting = false;
      this.running = false;
      this.pendingRetryError = null;
      this.emit({ type: 'error', error: emitAs });
      this.emit({ type: 'state-change', state: 'stopped' });
      return;
    }

    const backoffDelay = this.calculateBackoffDelay(this.retryAttempt);
    this.retryAttempt++;
    this.log(
      'warn',
      `Speech recognition attempt ${attemptsMade}/${this.retryConfig.maxRetries + 1} failed, retrying in ${backoffDelay.toFixed(0)}ms`,
      { error: reason, attempt: attemptsMade, backoffMs: Math.round(backoffDelay) }
    );

    // Hold `starting` across the gap so start() can't spawn a second instance,
    // and keep the last emitted state as-is rather than flapping stopped/listening.
    this.starting = true;
    this.running = false;

    const generation = this.generation;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (generation !== this.generation || !this.shouldRestart) return;
      this.pendingRetryError = null;
      this.launch(SpeechRecognitionCtor);
    }, backoffDelay);
  }

  stop() {
    const wasActive = this.running || this.starting;

    this.shouldRestart = false;
    this.running = false;
    this.starting = false;
    this.retryAttempt = 0;
    this.pendingRetryError = null;

    // Invalidate pending backoff timers and any handler still bound to an
    // instance we're about to drop, so nothing re-opens the mic after this.
    this.generation++;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.recognition) {
      try {
        this.recognition.stop();
        this.log('info', 'Speech recognition stopped by user');
      } catch (error) {
        this.log('warn', 'Error stopping speech recognition', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.recognition = null;
    }

    // The stopped instance's onend is now stale, so emit the transition here.
    if (wasActive) {
      this.emit({ type: 'state-change', state: 'stopped' });
    }
  }

  destroy() {
    this.stop();
    this.listeners = [];
    this.log('info', 'TranscriptionService destroyed');
  }
}
