import { statfs } from 'node:fs/promises';
import type { AppContext } from './app.js';
import { usageBytes } from './routes/blobs.js';

export type Level = 'ok' | 'warn' | 'stop';

const GiB = 1024 ** 3;

/**
 * Две независимые меры, срабатывает более строгая (спека 8.3):
 * квота Sync.CMD (80% → warn, 95% → stop) и свободное место на диске (20% → warn, 2 ГБ → stop).
 */
export function computeLevel(usage: number, quota: number, disk: { free: number; total: number } | null): { level: Level; warnings: string[] } {
  const warnings: string[] = [];
  let level: Level = 'ok';
  const bump = (l: Level) => {
    if (l === 'stop' || (l === 'warn' && level === 'ok')) level = l;
  };
  if (usage >= 0.95 * quota) {
    bump('stop');
    warnings.push('квота хранилища исчерпана: загрузка вложений остановлена');
  } else if (usage >= 0.8 * quota) {
    bump('warn');
    warnings.push('квота хранилища почти исчерпана: история вложений сокращена');
  }
  if (disk) {
    if (disk.free < 2 * GiB) {
      bump('stop');
      warnings.push('на диске сервера меньше 2 ГБ: загрузка вложений остановлена');
    } else if (disk.free < 0.2 * disk.total) {
      bump('warn');
      warnings.push('на диске сервера меньше 20% свободного места');
    }
  }
  return { level, warnings };
}

export async function freeDiskBytes(dir: string): Promise<{ free: number; total: number } | null> {
  try {
    const s = await statfs(dir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

export async function currentLevel(ctx: Pick<AppContext, 'db' | 'config' | 'diskProbe'>): Promise<{ level: Level; warnings: string[]; usage: number; disk: { free: number; total: number } | null }> {
  const usage = await usageBytes(ctx.db);
  const disk = ctx.diskProbe ? await ctx.diskProbe() : await freeDiskBytes(ctx.config.dataDir);
  return { ...computeLevel(usage, ctx.config.maxDataBytes, disk), usage, disk };
}
