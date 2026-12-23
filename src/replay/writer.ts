import type { AppConfig } from '../config/index.js';
import type { TestCase, TestResult } from '../testing/types.js';
import type { Opened } from '../d365fo/opened-pages.js';
import { redactSecrets } from '../d365fo/login.js';
import { valuesForRow } from '../devops/parameters.js';
import { iterationCount } from '../core/iterations.js';
import { needsLookup, replayProjectConfig, writeSpec, type DataRow } from './spec.js';
import type { RecordingState } from './recording.js';

export class RecordingWriter {
  private lastRecording?: { id: string; recordedRow: number; rows: DataRow[] };
  constructor(private cfg: AppConfig) {}

  save(tc: TestCase, recording: RecordingState, data: Record<string, string>, outcome: TestResult['outcome'], summary: string, opened?: Opened) {
    const recordedRow = Math.max(0, (tc.parameters?.row ?? 1) - 1);
    const count = iterationCount(tc);
    const last = this.lastRecording;
    const previous = last?.id === tc.id && last.recordedRow < recordedRow && last.rows.length === count ? last.rows : undefined;
    const rows = Array.from({ length: count }, (_, row) =>
      previous && row < recordedRow ? previous[row] : valuesForRow(tc.parameterData ?? [], row));
    for (const [key, value] of Object.entries(data)) {
      const name = key.replace(/^@/, '');
      const isParameter = (tc.parameters?.filled ?? []).some((p) => p.toLowerCase() === name.toLowerCase())
        || (tc.parameters?.unresolved ?? []).some((p) => p.toLowerCase() === name.toLowerCase())
        || rows.some((row) => name in row);
      // A lookup or capture belongs only to the row that produced it.
      if (isParameter && needsLookup(rows[recordedRow][name])) rows[recordedRow][name] = value;
    }
    const sensitive = rows.some((row) => Object.entries(row).some(([name, value]) =>
      /(?:password|passwd|secret|credential|access.?token|api.?key)/i.test(name) || redactSecrets(this.cfg, value) !== value));
    if (sensitive) {
      console.warn('[agent] standalone recording was not saved because a parameter row contains secret-shaped data');
    } else {
      const generated = writeSpec({
        cfg: replayProjectConfig(this.cfg), testCase: tc, rows, recordedRow,
        setup: recording.setup, steps: recording.steps, vars: recording.vars,
        result: { outcome, summary }, ...(opened ? { opened } : {}),
      });
      this.lastRecording = { id: tc.id, recordedRow, rows };
      return generated;
    }
  }
}
