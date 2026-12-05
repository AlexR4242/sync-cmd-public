export type ThemePref = 'auto' | 'light' | 'dark';

const STORAGE_KEY = 'synccmd.theme';

export function getTheme(): ThemePref {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (v === 'light' || v === 'dark' || v === 'auto') return v;
  } catch {
    // ignore storage errors
  }
  return 'auto';
}

let boundMedia = false;

export function resolveIsDark(pref = getTheme()): boolean {
  return (
    pref === 'dark' ||
    (pref === 'auto' && typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches)
  );
}

function syncRootTheme(pref: ThemePref): void {
  if (typeof document === 'undefined') return;
  const isDark = resolveIsDark(pref);
  const root = document.documentElement;
  root.classList.toggle('dark', isDark);
  root.classList.toggle('light', !isDark);
  if (pref === 'auto') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = pref;
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', isDark ? '#111218' : '#f8f8fa');
  }
}

export function applyTheme(pref = getTheme()): void {
  if (typeof document === 'undefined') return;
  syncRootTheme(pref);
  if (!boundMedia && typeof matchMedia !== 'undefined') {
    boundMedia = true;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener?.('change', () => {
      if (getTheme() === 'auto') syncRootTheme('auto');
    });
  }
}

export function setTheme(pref: ThemePref): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // ignore storage errors
  }
  applyTheme(pref);
}

export function cycleTheme(cur = getTheme()): ThemePref {
  const next: ThemePref = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
  setTheme(next);
  return next;
}
