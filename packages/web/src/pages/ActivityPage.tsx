import type { AuditEntry, AuditEvent } from '@sync-cmd/protocol';
import { Button, Card, Spinner, Tabs } from '@heroui/react';
import { Activity, AlertTriangle, Check, Cpu, RefreshCw, ShieldAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { audit, fmtDate, fmtRelative } from '../api.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt, type WebI18nKey } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

type FeedCategory = 'all' | 'auth' | 'vaults' | 'integrations' | 'ops';

function eventCategory(ev: AuditEvent): Exclude<FeedCategory, 'all'> {
  if (ev === 'login_ok' || ev === 'login_fail' || ev === 'password_change' || ev === 'logout_all')
    return 'auth';
  if (
    ev === 'vault_created' ||
    ev === 'vault_deleted' ||
    ev === 'device_paired' ||
    ev === 'pairing_created' ||
    ev === 'device_role_changed' ||
    ev === 'device_revoked'
  )
    return 'vaults';
  if (ev.startsWith('publish_') || ev.startsWith('mcp_')) return 'integrations';
  return 'ops';
}

function eventVisual(ev: AuditEvent) {
  if (
    ev === 'login_fail' ||
    ev === 'vault_deleted' ||
    ev === 'device_revoked' ||
    ev === 'mcp_token_revoked' ||
    ev === 'user_deleted'
  ) {
    return {
      icon: <AlertTriangle className="size-4" />,
      cls: 'bg-danger/12 text-danger border-danger/25',
    };
  }
  if (ev.startsWith('mcp_') || ev.startsWith('publish_')) {
    return {
      icon: <Cpu className="size-4" />,
      cls: 'bg-accent/12 text-accent border-accent/25',
    };
  }
  if (ev === 'backup_run' || ev === 'vault_created' || ev === 'device_paired' || ev === 'device_role_changed') {
    return {
      icon: <Check className="size-4" />,
      cls: 'bg-success/12 text-success border-success/25',
    };
  }
  return {
    icon: <Activity className="size-4" />,
    cls: 'bg-surface-secondary text-muted border-border',
  };
}

export function ActivityPage() {
  const { me } = useApp();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [category, setCategory] = useState<FeedCategory>('all');
  const [refreshing, setRefreshing] = useState(false);
  const tabsWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = tabsWrapRef.current?.querySelector<HTMLElement>('[aria-selected="true"], [data-selected="true"]');
    el?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }, [category]);

  const load = useCallback(async () => {
    setRefreshing(true);
    await runGuarded(async () => {
      const res = await audit.list(100);
      setEntries(res.entries);
    });
    setRefreshing(false);
  }, []);

  useEffect(() => {
    if (me?.isAdmin) void load();
  }, [load, me?.isAdmin]);

  const filtered = useMemo(() => {
    if (!entries) return [];
    if (category === 'all') return entries;
    return entries.filter((e) => eventCategory(e.event) === category);
  }, [category, entries]);

  if (me && !me.isAdmin) {
    return (
      <Card className="border border-border">
        <EmptyBox
          icon={<ShieldAlert className="size-6" />}
          title={wt('activity.title')}
          description={wt('users.forbidden')}
        />
      </Card>
    );
  }

  return (
    <div>
      <PageHeader
        title={wt('activity.title')}
        subtitle={wt('activity.subtitle')}
        actions={
          <Button variant="secondary" size="sm" isDisabled={refreshing} onPress={() => void load()}>
            <RefreshCw className={`size-4 ${refreshing ? 'animate-spin' : ''}`} />
            {wt('common.refresh')}
          </Button>
        }
      />

      <div ref={tabsWrapRef} className="mb-4 max-w-full overflow-x-auto pb-1">
        <Tabs
          selectedKey={category}
          onSelectionChange={(k) => setCategory(String(k) as FeedCategory)}
          className="w-fit"
        >
          <Tabs.ListContainer>
            <Tabs.List aria-label={wt('activity.title')}>
              <Tabs.Tab id="all" className="!w-auto shrink-0 whitespace-nowrap">
                {wt('activity.filterAll')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="auth" className="!w-auto shrink-0 whitespace-nowrap">
                {wt('activity.filterAuth')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="vaults" className="!w-auto shrink-0 whitespace-nowrap">
                {wt('activity.filterVaults')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="integrations" className="!w-auto shrink-0 whitespace-nowrap">
                {wt('activity.filterIntegrations')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="ops" className="!w-auto shrink-0 whitespace-nowrap">
                {wt('activity.filterOps')}
                <Tabs.Indicator />
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>
        </Tabs>
      </div>

      {entries === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : filtered.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Activity className="size-6" />}
            title={entries.length === 0 ? wt('activity.emptyTitle') : wt('vaults.filteredEmptyTitle')}
            description={
              entries.length === 0 ? wt('activity.emptyDesc') : wt('vaults.filteredEmptyDesc')
            }
            action={
              entries.length > 0 ? (
                <Button size="sm" variant="secondary" onPress={() => setCategory('all')}>
                  {wt('common.clearFilters')}
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <Card className="border border-border overflow-hidden">
          <div className="divide-y divide-border">
            {filtered.map((e, idx) => {
              const vis = eventVisual(e.event);
              const eventKey = `audit.${e.event}` as WebI18nKey;
              const metaParts = [e.actor, e.ip, e.detail].filter(Boolean).join(' · ');
              return (
                <div
                  key={`${e.ts}-${idx}`}
                  className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div
                      className={`flex size-9 shrink-0 items-center justify-center rounded-xl border ${vis.cls}`}
                    >
                      {vis.icon}
                    </div>
                    <div className="min-w-0">
                      <div className="text-foreground text-sm font-medium">{wt(eventKey)}</div>
                      {metaParts ? (
                        <div className="text-muted truncate text-xs">{metaParts}</div>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-2 pl-12 sm:flex-col sm:items-end sm:gap-0 sm:pl-0">
                    <span className="text-foreground/80 tabular-nums text-xs font-medium">
                      {fmtRelative(e.ts)}
                    </span>
                    <span className="text-muted tabular-nums text-[11px]">{fmtDate(e.ts)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}
    </div>
  );
}
