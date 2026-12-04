import type { EmotionReading, Emotion, BoundingBox } from '../../types/emotion';
import type { ModelGroup } from '../../types/facescope';

// face-api types used internally
interface FaceDetection {
  detection: {
    box: { x: number; y: number; width: number; height: number };
    score: number;
  };
  expressions: Record<string, number>;
}

let faceapi: any = null;
let isInitialized = false;
let initPromise: Promise<void> | null = null;

export class EmotionEngine {
  private detectionTimeout: number | null = null;
  private loopActive = false;
  private activeFeeds = new Map<string, HTMLVideoElement>();
  private feedQueue: string[] = [];
  private currentFeedIndex = 0;
  private onDetection: ((sourceId: string, readings: EmotionReading[]) => void) | null = null;
  private targetFps = 10;
  private loadedModels = new Set<ModelGroup>();
  private modelLoadPromises = new Map<ModelGroup, Promise<void>>();
  private initializationError: Error | null = null;

  async initialize(): Promise<void> {
    if (isInitialized) return;
    if (initPromise) return initPromise;

    initPromise = this._doInitialize();
    try {
      await initPromise;
    } finally {
      initPromise = null;
    }
  }

  private async _doInitialize(): Promise<void> {
    try {
      const faceapiModule = await import('@vladmandic/face-api');
      if (!faceapiModule || typeof faceapiModule !== 'object') {
        throw new Error('face-api module import returned invalid value');
      }
      faceapi = faceapiModule;

      const modelPath = '/models';
      if (!faceapi.nets || !faceapi.nets.tinyFaceDetector || !faceapi.nets.faceExpressionNet) {
        throw new Error('face-api module missing required nets');
      }

      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(modelPath),
        faceapi.nets.faceExpressionNet.loadFromUri(modelPath),
      ]);

      isInitialized = true;
    } catch (error) {
      this.initializationError = error instanceof Error ? error : new Error(String(error));
      console.error('Failed to initialize face-api:', error);
      throw error;
    }
  }

  setOnDetection(callback: (sourceId: string, readings: EmotionReading[]) => void) {
    this.onDetection = callback;
  }

  setTargetFps(fps: number) {
    this.targetFps = fps;
    if (this.loopActive) {
      this.stopDetectionLoop();
      this.startDetectionLoop();
    }
  }

  addFeed(sourceId: string, videoElement: HTMLVideoElement) {
    this.activeFeeds.set(sourceId, videoElement);
    this.feedQueue = Array.from(this.activeFeeds.keys());
  }

  removeFeed(sourceId: string) {
    const oldIndex = this.feedQueue.indexOf(sourceId);
    this.activeFeeds.delete(sourceId);
    this.feedQueue = Array.from(this.activeFeeds.keys());
    if (this.feedQueue.length === 0) {
      this.currentFeedIndex = 0;
    } else if (oldIndex >= 0 && oldIndex < this.currentFeedIndex) {
      this.currentFeedIndex = Math.max(0, this.currentFeedIndex - 1);
    } else if (this.currentFeedIndex >= this.feedQueue.length) {
      this.currentFeedIndex = 0;
    }
  }

  startDetectionLoop() {
    if (this.loopActive) return;
    this.loopActive = true;
    this.scheduleNextTick();
  }

  stopDetectionLoop() {
    this.loopActive = false;
    if (this.detectionTimeout !== null) {
      clearTimeout(this.detectionTimeout);
      this.detectionTimeout = null;
    }
  }

  private scheduleNextTick() {
    this.detectionTimeout = window.setTimeout(() => this.runTick(), 1000 / this.targetFps);
  }

  private async runTick() {
    this.detectionTimeout = null;
    if (!this.loopActive) return;

    if (this.feedQueue.length > 0) {
      // Round-robin: process one feed per tick
      const sourceId = this.feedQueue[this.currentFeedIndex];
      this.currentFeedIndex = (this.currentFeedIndex + 1) % this.feedQueue.length;

      const videoElement = this.activeFeeds.get(sourceId);
      if (videoElement && !videoElement.paused && !videoElement.ended) {
        try {
          const readings = await this.detectEmotions(videoElement, sourceId);
          this.onDetection?.(sourceId, readings);
        } catch (error) {
          // DOMException is expected when video is transitioning states
          if (!(error instanceof DOMException)) {
            console.error(`Emotion detection error for source ${sourceId}:`, error);
          }
        }
      }
    }

    // Schedule next tick only after detection completes, preventing concurrent runs
    if (this.loopActive) this.scheduleNextTick();
  }

  async detectEmotions(videoElement: HTMLVideoElement, sourceId: string = 'default'): Promise<EmotionReading[]> {
    if (!isInitialized || !faceapi) {
      if (this.initializationError) {
        throw new Error(`EmotionEngine not initialized: ${this.initializationError.message}`);
      }
      return [];
    }

    if (!videoElement || !(videoElement instanceof HTMLVideoElement)) {
      throw new Error('Invalid video element provided to detectEmotions');
    }

    let detections: FaceDetection[] | null = null;
    try {
      detections = await faceapi
        .detectAllFaces(videoElement, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }))
        .withFaceExpressions();
    } catch (error) {
      // Preserve DOMException so runTick's "video transitioning states" filter still matches it
      if (error instanceof DOMException) throw error;
      throw new Error(`Face detection failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!detections || !Array.isArray(detections)) {
      return [];
    }

    const now = Date.now();
    const results: EmotionReading[] = [];

    for (let index = 0; index < detections.length; index++) {
      const det = detections[index];
      
      if (!det || !det.detection || !det.detection.box) {
        console.warn(`Invalid detection at index ${index} for source ${sourceId}`);
        continue;
      }

      const box = det.detection.box;
      if (typeof box.x !== 'number' || typeof box.y !== 'number' || typeof box.width !== 'number' || typeof box.height !== 'number') {
        console.warn(`Invalid bounding box values at index ${index} for source ${sourceId}`);
        continue;
      }

      if (!Number.isFinite(box.x) || !Number.isFinite(box.y) || !Number.isFinite(box.width) || !Number.isFinite(box.height)) {
        console.warn(`Non-finite bounding box values at index ${index} for source ${sourceId}`);
        continue;
      }

      if (!det.expressions || typeof det.expressions !== 'object') {
        console.warn(`Invalid expressions data at index ${index} for source ${sourceId}`);
        continue;
      }

      const emotions = det.expressions as Record<Emotion, number>;
      const entries = Object.entries(emotions) as [Emotion, number][];

      // Guard: skip detections with no expression data
      if (entries.length === 0) continue;

      const sorted = entries.sort((a, b) => b[1] - a[1]);

      results.push({
        timestamp: now,
        faceId: `${sourceId}-face-${index}`,
        emotions,
        boundingBox: { x: box.x, y: box.y, width: box.width, height: box.height },
        dominantEmotion: sorted[0][0],
        confidence: sorted[0][1],
      });
    }

    return results;
  }

  /**
   * Lazily load additional model groups beyond the base tinyFaceDetector + faceExpressionNet.
   * Only loads models not yet loaded. Safe to call multiple times.
   */
  async loadModels(groups: ModelGroup[]): Promise<void> {
    if (!faceapi) {
      // Ensure base init has happened so faceapi module is available
      await this.initialize();
    }

    if (!faceapi || typeof faceapi !== 'object') {
      throw new Error('face-api module not available after initialization');
    }

    const modelPath = '/models';
    const toLoad = groups.filter((g) => !this.loadedModels.has(g));
    if (toLoad.length === 0) return;

    const promises = toLoad.map((group) => {
      // Deduplicate concurrent loads of the same model
      if (this.modelLoadPromises.has(group)) {
        return this.modelLoadPromises.get(group)!;
      }

      const p = (async () => {
        try {
          switch (group) {
            case 'ssdMobilenetv1':
              if (!faceapi.nets.ssdMobilenetv1) {
                throw new Error('ssdMobilenetv1 net not available in face-api');
              }
              await faceapi.nets.ssdMobilenetv1.loadFromUri(modelPath);
              break;
            case 'faceLandmark68':
              if (!faceapi.nets.faceLandmark68Net) {
                throw new Error('faceLandmark68Net net not available in face-api');
              }
              await faceapi.nets.faceLandmark68Net.loadFromUri(modelPath);
              break;
            case 'faceRecognition':
              if (!faceapi.nets.faceRecognitionNet) {
                throw new Error('faceRecognitionNet net not available in face-api');
              }
              await faceapi.nets.faceRecognitionNet.loadFromUri(modelPath);
              break;
            case 'faceExpression':
              if (!faceapi.nets.faceExpressionNet) {
                throw new Error('faceExpressionNet net not available in face-api');
              }
              await faceapi.nets.faceExpressionNet.loadFromUri(modelPath);
              break;
            case 'ageGender':
              if (!faceapi.nets.ageGenderNet) {
                throw new Error('ageGenderNet net not available in face-api');
              }
              await faceapi.nets.ageGenderNet.loadFromUri(modelPath);
              break;
          }
          this.loadedModels.add(group);
        } catch (error) {
          throw new Error(`Failed to load model ${group}: ${error instanceof Error ? error.message : String(error)}`);
        }
      })();

      this.modelLoadPromises.set(group, p);
      p.finally(() => this.modelLoadPromises.delete(group));
      return p;
    });

    await Promise.all(promises);
  }

  /** Returns the face-api module for direct access (e.g. faceapi.draw.*, faceapi.euclideanDistance) */
  getFaceApi(): any {
    return faceapi;
  }

  destroy() {
    this.stopDetectionLoop();
    this.activeFeeds.clear();
    this.feedQueue = [];
    this.onDetection = null;
  }
}
