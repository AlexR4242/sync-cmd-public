import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateScenario, minimize, runScenario, type Step } from '../src/scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const REG_DIR = join(here, 'regressions');
const SEEDS = Number(process.env.SIM_SEEDS ?? 40);
const FROM = Number(process.env.SIM_FROM ?? 1);
const STEPS = Number(process.env.SIM_STEPS ?? 60);
const E2EE = process.env.SIM_E2EE === '1';

async function failsWith(steps: Step[]): Promise<string | null> {
  try { await runScenario(steps, undefined, { e2ee: E2EE }); return null; } catch (e) { return (e as Error).message; }
}

describe('симулятор', () => {
  it(`случайные сценарии, seed ${FROM}..${FROM + SEEDS - 1}`, async () => {
    const failures: string[] = [];
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const steps = generateScenario(seed, STEPS);
      const err = await failsWith(steps);
      if (!err) continue;
      const minimal = await minimize(steps, async (s) => (await failsWith(s)) !== null);
      mkdirSync(REG_DIR, { recursive: true });
      writeFileSync(join(REG_DIR, `seed-${seed}.json`), JSON.stringify({ seed, error: err, steps: minimal }, null, 2));
      failures.push(`seed ${seed}: ${err} (минимизировано до ${minimal.length} шагов → regressions/seed-${seed}.json)`);
    }
    expect(failures, failures.join('\n')).toEqual([]);
  }, 600_000);

  const files = (() => { try { return readdirSync(REG_DIR).filter((f) => f.endsWith('.json')); } catch { return []; } })();
  for (const f of files) {
    it(`регрессия ${f}`, async () => {
      const { steps } = JSON.parse(readFileSync(join(REG_DIR, f), 'utf8')) as { steps: Step[] };
      await runScenario(steps);
      await runScenario(steps, undefined, { e2ee: true });
    }, 120_000);
  }
});
