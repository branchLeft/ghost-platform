import { writeFileAtomic } from './atomicWrite.js';

/**
 * Writes the time of the collector's last successful drain to one small file,
 * so an operator's look can read it without a running process. Each drain poll
 * that returns (empty or not) replaces the file atomically; a write that fails
 * is reported and never stops the drain.
 */
export interface LastDrainRecorder {
  recordDrain(at: Date): void;
}

export function createLastDrainRecorder(
  path: string,
  onError: (error: Error) => void
): LastDrainRecorder {
  return {
    recordDrain(at: Date): void {
      try {
        writeFileAtomic(path, `${JSON.stringify({ lastDrainAt: at.toISOString() })}\n`);
      } catch (error) {
        onError(error as Error);
      }
    },
  };
}
