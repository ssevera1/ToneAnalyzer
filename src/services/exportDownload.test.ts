// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { jsPDF } from 'jspdf';
import { downloadCSV, downloadPDF, exportEmotionCSV } from './exportService';
import type { EmotionSession } from '../types/emotion';

function emotionSession(overrides: Partial<EmotionSession> = {}): EmotionSession {
  return {
    name: 'Monitor 1',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_010_000,
    readings: [],
    sourceCount: 1,
    ...overrides,
  };
}

beforeEach(() => {
  // jsdom does not implement these; downloadBlob needs them to run.
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
});

describe('downloadPDF', () => {
  it('accepts a real jsPDF instance (its constructor returns a plain object, not `this`)', () => {
    const doc = new jsPDF();
    let saved = false;
    (doc as unknown as { save: () => void }).save = () => {
      saved = true;
    };
    expect(() => downloadPDF(doc, 'test.pdf')).not.toThrow();
    expect(saved).toBe(true);
  });

  it('rejects a value with no save method', () => {
    expect(() => downloadPDF({} as unknown as jsPDF, 'test.pdf')).toThrow(/invalid jsPDF instance/);
  });
});

describe('downloadCSV', () => {
  it('accepts the empty string produced by a reading-less, transcript-less emotion session', () => {
    const csv = exportEmotionCSV(emotionSession({ readings: [], transcript: [] }));
    expect(csv).toBe('');
    expect(() => downloadCSV(csv, 'test.csv')).not.toThrow();
  });

  it('rejects a non-string value', () => {
    expect(() => downloadCSV(undefined as unknown as string, 'test.csv')).toThrow(
      /empty or malformed content/
    );
  });
});
