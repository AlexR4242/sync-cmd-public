/**
 * Воспроизвести регрессию с подробным логом и дампом состояния:
 *   npx tsx packages/testkit/tools/replay.ts packages/testkit/test/regressions/seed-99.json
 */
import { readFileSync } from 'node:fs';
import { runScenario, type Step } from '../src/scenario.js';

const file = process.argv[2];
if (!file) { console.error('usage: replay.ts <regression.json>'); process.exit(2); }
const { steps } = JSON.parse(readFileSync(file, 'utf8')) as { steps: Step[] };
const show = (level: string) => (m: string, d?: object) => console.log(`[${level}]`, m, d ? JSON.stringify(d) : '');
const log = { debug() {}, info: show('i'), warn: show('w'), error: show('e') };
await runScenario(steps, undefined, { log, dump: true, e2ee: process.env.SIM_E2EE === '1' }).then(() => console.log('OK'), (e) => { console.log('FAILED:', (e as Error).message.slice(0, 500)); process.exit(1); });
