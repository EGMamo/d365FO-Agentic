// Prints how many cases of the newest run ended in each outcome, and nothing else about them.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? 'reports';
const files = existsSync(dir)
  ? readdirSync(dir, { recursive: true }).map(String).filter((f) => /(^|[\\/])results\.json$/.test(f)).map((f) => join(dir, f))
  : [];
const newest = files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const counts = { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0 };
for (const row of newest ? JSON.parse(readFileSync(newest, 'utf8')) : []) {
  counts.total += 1;
  if (row.outcome !== 'total' && Object.hasOwn(counts, row.outcome)) counts[row.outcome] += 1;
}
console.log(JSON.stringify(counts));
