import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EmotionEngine } from './EmotionEngine';

vi.mock('@vladmandic/face-api', () => ({
  nets: {
    tinyFaceDetector: { loadFromUri: vi.fn().mockResolvedValue(undefined) },
    faceExpressionNet: { loadFromUri: vi.fn().mockResolvedValue(undefined) },
  },
  TinyFaceDetectorOptions: class {},
  detectAllFaces: vi.fn(),
}));

class FakeVideoElement {}

describe('EmotionEngine.detectEmotions', () => {
  beforeEach(() => {
    vi.stubGlobal('HTMLVideoElement', FakeVideoElement);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('propagates DOMException unchanged so runTick\'s "video transitioning states" filter still matches it', async () => {
    const faceapi = await import('@vladmandic/face-api');
    const domException = new DOMException('video not ready', 'InvalidStateError');
    (faceapi.detectAllFaces as ReturnType<typeof vi.fn>).mockReturnValue({
      withFaceExpressions: vi.fn().mockRejectedValue(domException),
    });

    const engine = new EmotionEngine();
    await engine.initialize();

    const video = new FakeVideoElement() as unknown as HTMLVideoElement;
    const result = engine.detectEmotions(video);

    await expect(result).rejects.toBeInstanceOf(DOMException);
    await expect(result).rejects.toBe(domException);
  });
});
