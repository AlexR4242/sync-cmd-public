import type { MeRes, VaultInfo } from '@sync-cmd/protocol';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from '@heroui/react';
import { clearCiphers, getMe, session, vaults } from '../api.js';
import { getLocale, setLocale, wt, type WebLocale } from '../i18n.js';
import { captureSetupToken, fetchVersion, setupToken } from '../setupApi.js';
import { applyTheme, cycleTheme, getTheme, setTheme, type ThemePref } from '../theme.js';

export interface ParsedRoute {
  page: string;
  arg1?: string;
  arg2?: string;
  parts: string[];
}

export function parseHash(hash: string): ParsedRoute {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  return { page: parts[0] ?? '', arg1: parts[1], arg2: parts[2], parts };
}

export interface ConfirmOptions {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface PromptOptions extends ConfirmOptions {
  placeholder?: string;
  matchValue?: string;
}

type DialogRequest =
  | { kind: 'confirm'; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { kind: 'prompt'; opts: PromptOptions; resolve: (val: string | null) => void };

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to legacy textarea copy
    }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function showErrorToast(e: unknown): void {
  const rawMsg = e ? String((e as Error).message || e) : '';
  if (!rawMsg) return;
  const status = (e as { status?: number } | null)?.status;
  if (typeof status === 'number' && status >= 500) {
    const details = JSON.stringify(
      {
        status,
        message: rawMsg,
        route: typeof location !== 'undefined' ? location.hash : '',
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    );
    toast.danger(wt('err.serverGeneric'), {
      timeout: 8000,
      actionProps: {
        children: wt('err.copyDetails'),
        onPress: () => {
          void copyToClipboard(details).then((ok) => {
            if (ok) toast.success(wt('common.copied'), { timeout: 1800 });
          });
        },
      },
    });
    return;
  }
  toast.danger(rawMsg, { timeout: 6500 });
}

export async function runGuarded<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    showErrorToast(e);
    return undefined;
  }
}

interface AppContextValue {
  route: ParsedRoute;
  navigate: (hash: string) => void;
  locale: WebLocale;
  setAppLocale: (loc: WebLocale) => void;
  theme: ThemePref;
  setAppTheme: (pref: ThemePref) => void;
  cycleAppTheme: () => ThemePref;
  me: MeRes | null;
  meLoaded: boolean;
  refreshMe: () => Promise<MeRes | null>;
  vaultsList: VaultInfo[];
  refreshVaults: () => Promise<VaultInfo[]>;
  activeVault: VaultInfo | null;
  setActiveVault: (v: VaultInfo | null) => void;
  serverVersion: string | null;
  logout: () => void;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  prompt: (opts: PromptOptions) => Promise<string | null>;
  dialog: DialogRequest | null;
  closeDialog: () => void;
  commandOpen: boolean;
  setCommandOpen: (open: boolean) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<ParsedRoute>(() => {
    captureSetupToken();
    return parseHash(typeof location !== 'undefined' ? location.hash : '');
  });
  const [locale, setLocaleState] = useState<WebLocale>(() => getLocale());
  const [theme, setThemeState] = useState<ThemePref>(() => getTheme());
  const [me, setMe] = useState<MeRes | null>(null);
  const [meLoaded, setMeLoaded] = useState(false);
  const [vaultsList, setVaultsList] = useState<VaultInfo[]>([]);
  const [activeVault, setActiveVault] = useState<VaultInfo | null>(null);
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [dialogQueue, setDialogQueue] = useState<DialogRequest[]>([]);
  const [commandOpen, setCommandOpen] = useState(false);

  const navigate = useCallback((hash: string) => {
    const target = hash.startsWith('#') ? hash : `#${hash.startsWith('/') ? '' : '/'}${hash}`;
    if (location.hash === target) {
      setRoute(parseHash(target));
    } else {
      location.hash = target;
    }
  }, []);

  const setAppLocale = useCallback((loc: WebLocale) => {
    setLocale(loc);
    setLocaleState(loc);
    if (typeof document !== 'undefined') document.documentElement.lang = loc;
  }, []);

  const setAppTheme = useCallback((pref: ThemePref) => {
    setTheme(pref);
    setThemeState(pref);
  }, []);

  const cycleAppTheme = useCallback(() => {
    const next = cycleTheme(getTheme());
    setThemeState(next);
    const key =
      next === 'light' ? 'theme.shortLight' : next === 'dark' ? 'theme.shortDark' : 'theme.shortAuto';
    toast.info(wt(key), { timeout: 1400 });
    return next;
  }, []);

  const refreshMe = useCallback(async (): Promise<MeRes | null> => {
    if (!session.token) {
      setMe(null);
      setMeLoaded(true);
      return null;
    }
    try {
      const m = await getMe();
      setMe(m);
      setMeLoaded(true);
      return m;
    } catch {
      setMe(null);
      setMeLoaded(true);
      return null;
    }
  }, []);

  const refreshVaults = useCallback(async (): Promise<VaultInfo[]> => {
    if (!session.token) {
      setVaultsList([]);
      return [];
    }
    try {
      const list = await vaults.list();
      setVaultsList(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  const logout = useCallback(() => {
    session.token = null;
    clearCiphers();
    setMe(null);
    setVaultsList([]);
    setActiveVault(null);
    navigate('#/login');
  }, [navigate]);

  const confirm = useCallback(
    (opts: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setDialogQueue((prev) => [...prev, { kind: 'confirm', opts, resolve }]);
      }),
    [],
  );

  const prompt = useCallback(
    (opts: PromptOptions) =>
      new Promise<string | null>((resolve) => {
        setDialogQueue((prev) => [...prev, { kind: 'prompt', opts, resolve }]);
      }),
    [],
  );

  const closeDialog = useCallback(() => {
    setDialogQueue((prev) => prev.slice(1));
  }, []);

  useEffect(() => {
    applyTheme(theme);
    if (typeof document !== 'undefined') document.documentElement.lang = locale;
  }, [locale, theme]);

  useEffect(() => {
    void fetchVersion().then((v) => {
      if (v) setServerVersion(v);
    });
  }, []);

  useEffect(() => {
    const onHash = () => setRoute(parseHash(location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Auth redirects matching legacy router contract
  useEffect(() => {
    if (route.page === 'setup' || (setupToken.value && !session.token)) return;
    if (!session.token && route.page !== 'login') {
      navigate('#/login');
      return;
    }
    if (session.token && (route.page === 'login' || route.parts.length === 0)) {
      navigate('#/vaults');
    }
  }, [navigate, route]);

  // Keep user & vault list hydrated when logged in
  useEffect(() => {
    const isAuthPage = !session.token || route.page === 'login' || route.page === 'setup';
    if (isAuthPage) {
      setMe(null);
      setMeLoaded(true);
      setActiveVault(null);
      return;
    }
    void refreshMe().then((m) => {
      if (m) void refreshVaults();
    });
  }, [refreshMe, refreshVaults, route.page]);

  // Also keep activeVault synced cleanly when leaving vault routes
  useEffect(() => {
    if (route.page !== 'vault') {
      setActiveVault(null);
    }
  }, [route.page]);

  const value = useMemo<AppContextValue>(
    () => ({
      route,
      navigate,
      locale,
      setAppLocale,
      theme,
      setAppTheme,
      cycleAppTheme,
      me,
      meLoaded,
      refreshMe,
      vaultsList,
      refreshVaults,
      activeVault,
      setActiveVault,
      serverVersion,
      logout,
      confirm,
      prompt,
      dialog: dialogQueue[0] ?? null,
      closeDialog,
      commandOpen,
      setCommandOpen,
    }),
    [
      route,
      navigate,
      locale,
      setAppLocale,
      theme,
      setAppTheme,
      cycleAppTheme,
      me,
      meLoaded,
      refreshMe,
      vaultsList,
      refreshVaults,
      activeVault,
      serverVersion,
      logout,
      confirm,
      prompt,
      dialogQueue,
      closeDialog,
      commandOpen,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}
