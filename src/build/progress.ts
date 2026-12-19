import { statSync } from 'node:fs';

export interface BuildProgress {
  stage: 'binary' | 'search-tokenize' | 'search-sort' | 'search-postings' | 'reference';
  completed: number;
  total: number | null;
  unit: 'bytes' | 'records';
  state: 'running' | 'completed';
}
export type BuildProgressCallback = (event: BuildProgress) => void;

/** Optional observer; telemetry must never change build success or output. */
export function buildProgress(stage: BuildProgress['stage'], file: string | null, callback?: BuildProgressCallback,
  unit: BuildProgress['unit'] = 'bytes') {
  if (file !== null && unit !== 'bytes') throw new Error('File progress requires byte units');
  const total = file === null ? null : callback ? statSync(file).size : 0;
  let last = 0, processed = 0;
  const emit = (completed: number, state: BuildProgress['state'] = 'running', force = false) => {
    processed = completed;
    if (!callback || (!force && Date.now() - last < 1000)) return;
    last = Date.now();
    try { callback({ stage, completed: total === null ? completed : Math.min(total, completed), total, unit, state }); } catch { /* observer only */ }
  };
  emit(0, 'running', true);
  return { update: (bytes: number) => emit(bytes), finish: () => emit(total ?? processed, 'completed', true) };
}
