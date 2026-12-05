import { Avatar, Button, Chip, Drawer, Kbd, Separator } from '@heroui/react';
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  Cpu,
  FileText,
  Globe,
  HardDrive,
  History,
  Lock,
  LogOut,
  Menu,
  Monitor,
  MonitorSmartphone,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Server,
  Sun,
  Users,
  Vault,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { session } from '../api.js';
import { wt, type WebI18nKey } from '../i18n.js';
import { useApp } from '../lib/appContext.js';
import { IconButton } from './IconButton.js';

const SIDEBAR_STORAGE_KEY = 'synccmd.sidebar.collapsed';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

interface NavItemDef {
  href: string;
  label: string;
  icon: ReactNode;
  active: boolean;
}

export function AppShell({ children }: { children: ReactNode }) {
  const {
    route,
    locale,
    setAppLocale,
    theme,
    cycleAppTheme,
    me,
    activeVault,
    serverVersion,
    logout,
    setCommandOpen,
  } = useApp();

  const [collapsed, setCollapsed] = useState<boolean>(() => readCollapsed());
  const [mobileOpen, setMobileOpen] = useState(false);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Close mobile drawer on route change
  useEffect(() => {
    setMobileOpen(false);
  }, [route.page, route.arg1, route.arg2]);

  // Global "/" shortcut to focus [data-search-input="true"] (ignoring overlays/inputs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== '/' ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        document.querySelector('[role="dialog"], [role="alertdialog"]')
      ) {
        return;
      }
      const active = document.activeElement;
      if (
        active &&
        (active.matches('input, textarea, select') || (active as HTMLElement).isContentEditable)
      ) {
        return;
      }
      const searchInput = document.querySelector<HTMLInputElement>('[data-search-input="true"]');
      if (!searchInput) return;
      e.preventDefault();
      const prev = searchInput.value;
      const swallowSlash = (ev: Event): void => {
        if (ev.type === 'beforeinput' && (ev as InputEvent).data === '/') {
          ev.preventDefault();
        } else if (ev.type === 'input' && searchInput.value === '/') {
          searchInput.value = prev;
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      };
      searchInput.addEventListener('beforeinput', swallowSlash);
      searchInput.addEventListener('input', swallowSlash);
      const cleanup = (): void => {
        searchInput.removeEventListener('beforeinput', swallowSlash);
        searchInput.removeEventListener('input', swallowSlash);
      };
      document.addEventListener('keyup', cleanup, { once: true });
      setTimeout(cleanup, 120);
      searchInput.focus();
      searchInput.select();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const isAuth = !session.token || route.page === 'login' || route.page === 'setup';

  const themeIcon =
    theme === 'light' ? (
      <Sun className="size-4" />
    ) : theme === 'dark' ? (
      <Moon className="size-4" />
    ) : (
      <Monitor className="size-4" />
    );
  const themeLabelKey: WebI18nKey =
    theme === 'light' ? 'theme.shortLight' : theme === 'dark' ? 'theme.shortDark' : 'theme.shortAuto';

  const utilityButtons = (
    <div className="flex items-center gap-1.5">
      <IconButton label={wt(themeLabelKey)} onPress={() => cycleAppTheme()}>
        {themeIcon}
      </IconButton>
      <Button
        size="sm"
        variant="tertiary"
        onPress={() => setAppLocale(locale === 'ru' ? 'en' : 'ru')}
        aria-label={locale === 'ru' ? 'Switch to English' : 'Переключить на русский'}
      >
        {locale === 'ru' ? 'EN' : 'RU'}
      </Button>
    </div>
  );

  if (isAuth) {
    return (
      <div className="flex min-h-dvh flex-col">
        <a
          href="#main-content"
          className="focus:bg-surface focus:text-foreground sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:px-3 focus:py-2 focus:shadow-md"
        >
          {wt('a11y.skipToContent')}
        </a>
        <header className="flex items-center justify-between px-4 py-3 sm:px-6">
          <a href="#/vaults" className="text-foreground flex items-center gap-2.5 font-semibold">
            <img src="/icon.svg" alt="" width={26} height={26} className="rounded-md" />
            <span>Sync.CMD</span>
          </a>
          {utilityButtons}
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-4 py-6 outline-none"
        >
          {children}
        </main>
        {serverVersion ? (
          <footer className="text-muted py-4 text-center text-xs">{`Sync.CMD ${serverVersion}`}</footer>
        ) : null}
      </div>
    );
  }

  const page = route.page;
  const vaultId = page === 'vault' ? route.arg1 : undefined;
  const rawVaultTab = page === 'vault' ? (route.arg2 ?? 'devices') : '';
  const vaultTab = rawVaultTab === 'disk' ? 'settings' : rawVaultTab;
  const isHistoryGroup = vaultTab === 'history' || vaultTab === 'trash' || vaultTab === 'conflicts';
  const isVaultAdmin = !activeVault?.role || activeVault.role === 'admin';

  const groups: { title?: string; items: NavItemDef[] }[] = [];
  if (page === 'vault' && vaultId) {
    groups.push({
      items: [
        {
          href: '#/vaults',
          label: wt('nav.allVaults'),
          icon: <ArrowLeft className="size-4" />,
          active: false,
        },
      ],
    });
    groups.push({
      title: wt('vaultNav.content'),
      items: [
        {
          href: `#/vault/${vaultId}/notes`,
          label: wt('tabs.notes'),
          icon: <FileText className="size-4" />,
          active: vaultTab === 'notes',
        },
        {
          href: `#/vault/${vaultId}/history`,
          label: wt('vaultNav.historyRecovery'),
          icon: <History className="size-4" />,
          active: isHistoryGroup,
        },
      ],
    });
    groups.push({
      title: wt('vaultNav.connect'),
      items: [
        {
          href: `#/vault/${vaultId}/devices`,
          label: wt('tabs.devices'),
          icon: <MonitorSmartphone className="size-4" />,
          active: vaultTab === 'devices',
        },
        {
          href: `#/vault/${vaultId}/publications`,
          label: wt('tabs.publications'),
          icon: <Globe className="size-4" />,
          active: vaultTab === 'publications',
        },
        ...(isVaultAdmin
          ? [
              {
                href: `#/vault/${vaultId}/mcp`,
                label: wt('tabs.mcp'),
                icon: <Cpu className="size-4" />,
                active: vaultTab === 'mcp',
              },
              {
                href: `#/vault/${vaultId}/members`,
                label: wt('tabs.members'),
                icon: <Users className="size-4" />,
                active: vaultTab === 'members',
              },
            ]
          : []),
      ],
    });
    groups.push({
      title: wt('vaultNav.manage'),
      items: [
        {
          href: `#/vault/${vaultId}/settings`,
          label: wt('vaultNav.settings'),
          icon: <HardDrive className="size-4" />,
          active: vaultTab === 'settings',
        },
      ],
    });
  } else {
    groups.push({
      title: wt('nav.workspace'),
      items: [
        {
          href: '#/vaults',
          label: wt('nav.vaults'),
          icon: <Vault className="size-4" />,
          active: page === 'vaults',
        },
      ],
    });
    if (me?.isAdmin) {
      groups.push({
        title: wt('nav.admin'),
        items: [
          {
            href: '#/activity',
            label: wt('nav.activity'),
            icon: <Activity className="size-4" />,
            active: page === 'activity',
          },
          {
            href: '#/users',
            label: wt('nav.users'),
            icon: <Users className="size-4" />,
            active: page === 'users',
          },
          {
            href: '#/ops/backups',
            label: wt('nav.ops'),
            icon: <Server className="size-4" />,
            active: page === 'ops',
          },
        ],
      });
    }
  }

  // Compute current breadcrumb title
  let breadcrumbTitle = wt('nav.vaults');
  if (page === 'activity') breadcrumbTitle = wt('nav.activity');
  else if (page === 'users') breadcrumbTitle = wt('nav.users');
  else if (page === 'ops') breadcrumbTitle = wt('nav.ops');
  else if (page === 'account') breadcrumbTitle = wt('nav.account');
  else if (page === 'vault') {
    if (vaultTab === 'notes') breadcrumbTitle = wt('tabs.notes');
    else if (isHistoryGroup) breadcrumbTitle = wt('vaultNav.historyRecovery');
    else if (vaultTab === 'devices') breadcrumbTitle = wt('tabs.devices');
    else if (vaultTab === 'publications') breadcrumbTitle = wt('tabs.publications');
    else if (vaultTab === 'mcp') breadcrumbTitle = wt('tabs.mcp');
    else if (vaultTab === 'members') breadcrumbTitle = wt('tabs.members');
    else if (vaultTab === 'settings') breadcrumbTitle = wt('vaultNav.settings');
    else breadcrumbTitle = wt('tabs.devices');
  }

  const renderSidebarBody = (isCompact: boolean, onNavClick?: () => void) => (
    <div className="flex h-full flex-col">
      <div
        className={`border-border flex h-14 shrink-0 items-center border-b px-3 ${
          isCompact ? 'justify-center' : 'justify-between'
        }`}
      >
        <a
          href="#/vaults"
          onClick={onNavClick}
          className="text-foreground flex items-center gap-2.5 font-semibold tracking-tight"
        >
          <img src="/icon.svg" alt="" width={24} height={24} className="shrink-0 rounded-md" />
          {!isCompact ? <span className="text-[15px]">Sync.CMD</span> : null}
        </a>
      </div>

      {page === 'vault' && activeVault && !isCompact ? (
        <div className="border-border mx-3 mt-3 flex items-center justify-between gap-2 rounded-xl border bg-[var(--surface-secondary)] px-3 py-2">
          <span className="text-foreground truncate text-sm font-semibold" title={activeVault.name}>
            {activeVault.name}
          </span>
          {activeVault.e2ee ? (
            <Chip size="sm" color="accent" variant="soft" className="gap-1">
              <Lock className="size-3" />
              E2EE
            </Chip>
          ) : null}
        </div>
      ) : null}

      <nav
        aria-label={wt('nav.workspace')}
        className="flex flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-4"
      >
        {groups.map((grp, gi) => (
          <div key={grp.title ?? gi} className="flex flex-col gap-1">
            {grp.title && !isCompact ? (
              <div className="text-muted px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wider">
                {grp.title}
              </div>
            ) : null}
            {grp.items.map((item) => (
              <a
                key={item.href}
                href={item.href}
                onClick={onNavClick}
                title={isCompact ? item.label : undefined}
                aria-current={item.active ? 'page' : undefined}
                className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm transition-colors ${
                  isCompact ? 'justify-center' : ''
                } ${
                  item.active
                    ? 'bg-accent/12 text-accent font-medium'
                    : 'text-foreground/80 hover:bg-surface-secondary hover:text-foreground'
                }`}
              >
                <span className="shrink-0">{item.icon}</span>
                {!isCompact ? <span className="truncate">{item.label}</span> : null}
              </a>
            ))}
          </div>
        ))}
      </nav>

      <div className="border-border mt-auto flex flex-col gap-2 border-t p-2.5">
        {me ? (
          <div className={`flex items-center gap-2 ${isCompact ? 'flex-col' : 'justify-between'}`}>
            <a
              href="#/account"
              onClick={onNavClick}
              title={me.login}
              className={`hover:bg-surface-secondary flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors ${
                page === 'account' ? 'bg-accent/12 text-accent' : 'text-foreground'
              }`}
            >
              <Avatar size="sm" className="shrink-0">
                <Avatar.Fallback>{me.login.slice(0, 2).toUpperCase()}</Avatar.Fallback>
              </Avatar>
              {!isCompact ? (
                <div className="flex min-w-0 flex-col">
                  <span className="truncate text-sm font-medium leading-tight">{me.login}</span>
                  <span className="text-muted truncate text-[11px] leading-tight">
                    {wt(me.isAdmin ? 'users.adminLabel' : 'users.memberLabel')}
                  </span>
                </div>
              ) : null}
            </a>
            <IconButton label={wt('nav.logout')} variant="ghost" onPress={logout}>
              <LogOut className="size-4" />
            </IconButton>
          </div>
        ) : null}
        {serverVersion && !isCompact ? (
          <>
            <Separator />
            <div className="text-muted px-2 text-[11px]">{`Sync.CMD ${serverVersion}`}</div>
          </>
        ) : null}
      </div>
    </div>
  );

  const isWidePage = page === 'vault' && (vaultTab === 'notes' || vaultTab === 'history');

  return (
    <div className="flex min-h-dvh w-full">
      <a
        href="#main-content"
        className="focus:bg-surface focus:text-foreground sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:px-3 focus:py-2 focus:shadow-md"
      >
        {wt('a11y.skipToContent')}
      </a>

      {/* Desktop persistent sidebar */}
      <aside
        aria-label={wt('nav.workspace')}
        className={`border-border bg-surface hidden shrink-0 flex-col border-r transition-[width] duration-200 md:sticky md:top-0 md:flex md:h-dvh ${
          collapsed ? 'w-[68px]' : 'w-[256px]'
        }`}
      >
        {renderSidebarBody(collapsed)}
      </aside>

      {/* Mobile HeroUI Drawer */}
      <Drawer isOpen={mobileOpen} onOpenChange={setMobileOpen}>
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="left">
            <Drawer.Dialog className="h-full w-[272px] p-0">
              {renderSidebarBody(false, () => setMobileOpen(false))}
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="border-border bg-surface/85 sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b px-4 backdrop-blur-md sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <div className="md:hidden">
              <IconButton
                label={wt(mobileOpen ? 'nav.closeMenu' : 'nav.openMenu')}
                onPress={() => setMobileOpen((o) => !o)}
              >
                <Menu className="size-4" />
              </IconButton>
            </div>
            <div className="hidden md:block">
              <IconButton
                label={wt(collapsed ? 'nav.expandSidebar' : 'nav.collapseSidebar')}
                variant="ghost"
                onPress={toggleCollapsed}
              >
                {collapsed ? (
                  <PanelLeftOpen className="size-4" />
                ) : (
                  <PanelLeftClose className="size-4" />
                )}
              </IconButton>
            </div>

            <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm">
              {page === 'vault' && activeVault ? (
                <>
                  <a
                    href="#/vaults"
                    className="text-muted hover:text-foreground hidden truncate sm:inline"
                  >
                    {wt('nav.vaults')}
                  </a>
                  <ChevronRight className="text-muted hidden size-3.5 shrink-0 sm:inline" />
                  <span className="text-muted max-w-[140px] truncate font-medium sm:max-w-[200px]">
                    {activeVault.name}
                  </span>
                  <ChevronRight className="text-muted size-3.5 shrink-0" />
                  <span className="text-foreground truncate font-semibold">{breadcrumbTitle}</span>
                </>
              ) : (
                <span className="text-foreground truncate font-semibold">{breadcrumbTitle}</span>
              )}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="tertiary"
              onPress={() => setCommandOpen(true)}
              aria-label={wt('cmd.openTooltip')}
              className="hidden sm:inline-flex gap-2"
            >
              <Search className="size-3.5" />
              <span className="text-muted text-xs">{wt('nav.quickJump')}</span>
              <Kbd>Ctrl+K</Kbd>
            </Button>
            <div className="sm:hidden">
              <IconButton label={wt('cmd.openTooltip')} onPress={() => setCommandOpen(true)}>
                <Search className="size-4" />
              </IconButton>
            </div>
            {utilityButtons}
          </div>
        </header>

        <main
          id="main-content"
          tabIndex={-1}
          className={`mx-auto w-full flex-1 px-4 py-6 outline-none sm:px-6 ${
            isWidePage ? 'max-w-[1380px]' : 'max-w-[1160px]'
          }`}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
