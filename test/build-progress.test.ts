import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildBinaryFiles, buildSearchIndex, type BuildProgress } from '../src/build.js';

describe('optional measured builder progress', () => {
  it('reports real input totals and completes only after output writes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'engine-progress-'));
    try {
      const input = path.join(dir, 'data.tsv');
      const data = '20123456789\tTEXTIL PERÚ\n20987654321\tMODA\n';
      writeFileSync(input, data);
      const events: BuildProgress[] = [];
      const result = await buildBinaryFiles(input, dir, 'sample', {
        idLength: 11, idRegex: /^\d{11}$/, prefixLength: 2, fieldCount: 1,
        onProgress: event => {
          if (event.state === 'completed') expect(readFileSync(path.join(dir, 'sample.idx')).length).toBeGreaterThan(16);
          events.push(event);
        },
      });
      expect(result.recordCount).toBe(2);
      expect(events[0]).toMatchObject({ stage: 'binary', completed: 0, total: Buffer.byteLength(data), state: 'running' });
      expect(events.at(-1)).toMatchObject({ completed: Buffer.byteLength(data), state: 'completed' });
      const searchEvents: BuildProgress[] = [];
      await buildSearchIndex(input, dir, 'sample', { searchFieldIndex: 0, idRegex: /^\d{11}$/, onProgress: e => searchEvents.push(e) }, 2);
      expect(searchEvents.filter(e => e.state === 'completed').map(e => e.stage)).toEqual(['search-tokenize', 'search-sort', 'search-postings']);
      expect(searchEvents.every(e => e.total !== null && e.completed <= e.total)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not let an observer failure change binary output', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'engine-observer-'));
    try {
      const input = path.join(dir, 'data.tsv'); writeFileSync(input, '20123456789\tNAME\n');
      const config = { idLength: 11, idRegex: /^\d{11}$/, prefixLength: 2, fieldCount: 1 };
      const plain = await buildBinaryFiles(input, dir, 'plain', config);
      const observed = await buildBinaryFiles(input, dir, 'observed', { ...config, onProgress: () => { throw new Error('telemetry unavailable'); } });
      expect(readFileSync(plain.shardPaths[0])).toEqual(readFileSync(observed.shardPaths[0]));
      expect(readFileSync(plain.idxPath)).toEqual(readFileSync(observed.idxPath));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
