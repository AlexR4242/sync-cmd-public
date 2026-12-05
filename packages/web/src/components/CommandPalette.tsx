import { Chip, Kbd, Modal } from '@heroui/react';
import {
  Activity,
  Archive,
  Cpu,
  FileText,
  Globe,
  HardDrive,
  History,
  KeyRound,
  Languages,
  Lock,
  MonitorSmartphone,
  Palette,
  Search,
  Server,
  Users,
  Vault,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { wt } from '../i18n.js';
import { useApp } from '../lib/appContext.js';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  sub?: string;
  icon: ReactNode;
  badge?: string;
  run: () => void;
}

export function CommandPalette() {
  const {
    commandOpen,
    setCommandOpen,
    navigate,
    me,
    vaultsList,
    activeVault,
    cycleAppTheme,
    locale,
    setAppLocale,
  } = useApp();
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (commandOpen) {
      setQuery('');
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [commandOpen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!me) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen(!commandOpen);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandOpen, me, setCommandOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    if (!me) return [];
    const list: PaletteItem[] = [
      {
        id: 'nav-vaults',
        group: wt('cmd.groupNav'),
        label: wt('nav.vaults'),
        icon: <Vault className="size-4" />,
        run: () => navigate('#/vaults'),
      },
      {
        id: 'nav-account',
        group: wt('cmd.groupNav'),
        label: wt('nav.account'),
        sub: me.login,
        icon: <KeyRound className="size-4" />,
        run: () => navigate('#/account/security'),
      },
    ];

    if (me.isAdmin) {
      list.push(
        {
          id: 'nav-activity',
          group: wt('cmd.groupNav'),
          label: wt('nav.activity'),
          icon: <Activity className="size-4" />,
          run: () => navigate('#/activity'),
        },
        {
          id: 'nav-users',
          group: wt('cmd.groupNav'),
          label: wt('nav.users'),
          icon: <Users className="size-4" />,
          run: () => navigate('#/users'),
        },
        {
          id: 'nav-ops',
          group: wt('cmd.groupNav'),
          label: wt('nav.ops'),
          icon: <Server className="size-4" />,
          run: () => navigate('#/ops/backups'),
        },
      );
    }

    if (activeVault) {
      const vid = activeVault.id;
      const isVaultAdmin = !activeVault.role || activeVault.role === 'admin';
      list.push(
        {
          id: 'v-notes',
          group: activeVault.name,
          label: wt('tabs.notes'),
          icon: <FileText className="size-4" />,
          run: () => navigate(`#/vault/${vid}/notes`),
        },
        {
          id: 'v-history',
          group: activeVault.name,
          label: wt('vaultNav.historyRecovery'),
          icon: <History className="size-4" />,
          run: () => navigate(`#/vault/${vid}/history`),
        },
        {
          id: 'v-devices',
          group: activeVault.name,
          label: wt('tabs.devices'),
          icon: <MonitorSmartphone className="size-4" />,
          run: () => navigate(`#/vault/${vid}/devices`),
        },
        {
          id: 'v-pub',
          group: activeVault.name,
          label: wt('tabs.publications'),
          icon: <Globe className="size-4" />,
          run: () => navigate(`#/vault/${vid}/publications`),
        },
      );
      if (isVaultAdmin) {
        list.push(
          {
            id: 'v-mcp',
            group: activeVault.name,
            label: wt('tabs.mcp'),
            icon: <Cpu className="size-4" />,
            run: () => navigate(`#/vault/${vid}/mcp`),
          },
          {
            id: 'v-members',
            group: activeVault.name,
            label: wt('tabs.members'),
            icon: <Users className="size-4" />,
            run: () => navigate(`#/vault/${vid}/members`),
          },
        );
      }
      list.push({
        id: 'v-settings',
        group: activeVault.name,
        label: wt('vaultNav.settings'),
        icon: <HardDrive className="size-4" />,
        run: () => navigate(`#/vault/${vid}/settings`),
      });
    }

    for (const v of vaultsList) {
      list.push({
        id: `vault-${v.id}`,
        group: wt('cmd.groupVaults'),
        label: v.name,
        sub: `${wt('vaults.filesCount', { n: v.fileCount })} · ${wt('vaults.devicesCount', { n: v.deviceCount ?? 0 })}`,
        badge: v.e2ee ? 'E2EE' : undefined,
        icon: v.e2ee ? <Lock className="size-4" /> : <Archive className="size-4" />,
        run: () => navigate(`#/vault/${v.id}`),
      });
    }

    list.push(
      {
        id: 'act-theme',
        group: wt('cmd.groupActions'),
        label: wt('cmd.toggleTheme'),
        icon: <Palette className="size-4" />,
        run: () => {
          cycleAppTheme();
        },
      },
      {
        id: 'act-lang',
        group: wt('cmd.groupActions'),
        label: wt('cmd.toggleLang'),
        icon: <Languages className="size-4" />,
        run: () => setAppLocale(locale === 'ru' ? 'en' : 'ru'),
      },
    );

    return list;
  }, [activeVault, cycleAppTheme, locale, me, navigate, setAppLocale, vaultsList]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        it.label.toLowerCase().includes(q) ||
        it.group.toLowerCase().includes(q) ||
        (it.sub && it.sub.toLowerCase().includes(q)),
    );
  }, [items, query]);

  useEffect(() => {
    if (selectedIdx >= filtered.length) setSelectedIdx(0);
  }, [filtered.length, selectedIdx]);

  const execute = (item: PaletteItem | undefined) => {
    if (!item) return;
    setCommandOpen(false);
    item.run();
  };

  // Group filtered items preserving order
  const grouped = useMemo(() => {
    const map = new Map<string, PaletteItem[]>();
    for (const item of filtered) {
      const arr = map.get(item.group) ?? [];
      arr.push(item);
      map.set(item.group, arr);
    }
    return [...map.entries()];
  }, [filtered]);

  return (
    <Modal isOpen={commandOpen} onOpenChange={setCommandOpen}>
      <Modal.Backdrop variant="blur">
        <Modal.Container placement="top" size="md">
          <Modal.Dialog className="p-0 overflow-hidden">
            <div className="border-border flex items-center gap-2.5 border-b px-4 py-3">
              <Search className="text-muted size-4 shrink-0" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelectedIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedIdx((i) =>
                      filtered.length ? (i - 1 + filtered.length) % filtered.length : 0,
                    );
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    execute(filtered[selectedIdx]);
                  }
                }}
                placeholder={wt('cmd.placeholder')}
                aria-label={wt('cmd.placeholder')}
                className="text-foreground placeholder:text-muted w-full bg-transparent text-sm outline-none"
              />
              <Kbd>Esc</Kbd>
            </div>
            <Modal.Body className="max-h-96 overflow-y-auto p-2">
              {filtered.length === 0 ? (
                <div className="text-muted py-8 text-center text-sm">{wt('cmd.noResults')}</div>
              ) : (
                grouped.map(([group, groupItems]) => (
                  <div key={group} className="mb-2 last:mb-0">
                    <div className="text-muted px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider">
                      {group}
                    </div>
                    <div className="flex flex-col gap-0.5">
                      {groupItems.map((it) => {
                        const globalIndex = filtered.indexOf(it);
                        const isSelected = globalIndex === selectedIdx;
                        return (
                          <button
                            key={it.id}
                            type="button"
                            onMouseEnter={() => setSelectedIdx(globalIndex)}
                            onClick={() => execute(it)}
                            className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${
                              isSelected
                                ? 'bg-accent/15 text-foreground'
                                : 'text-foreground hover:bg-surface-secondary'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <span className="text-muted shrink-0">{it.icon}</span>
                              <span className="truncate font-medium">{it.label}</span>
                              {it.sub ? (
                                <span className="text-muted truncate text-xs">{it.sub}</span>
                              ) : null}
                            </span>
                            {it.badge ? (
                              <Chip size="sm" color="accent" variant="soft">
                                {it.badge}
                              </Chip>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
