#!/usr/bin/env node
// Rebuilds the synthetic seed fixtures of the offline verdict check (evals/fixtures/synthetic-*.json) from
// src/eval/synthetic.ts. Run `npm run build` first. Real captures in the same folder are left alone.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { syntheticFixtures } from '../dist/eval/synthetic.js';

const dir = join('evals', 'fixtures');
mkdirSync(dir, { recursive: true });
for (const name of readdirSync(dir)) if (/^synthetic-.*\.json$/.test(name)) rmSync(join(dir, name));
const fixtures = await syntheticFixtures();
for (const f of fixtures) writeFileSync(join(dir, `${f.id}.json`), JSON.stringify(f, null, 2) + '\n', 'utf8');
console.log(`Wrote ${fixtures.length} synthetic fixtures to ${dir}.`);
