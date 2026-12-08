import { GUIDE_PLUGIN_URL, obsidianPairLink, type DeviceInfo, type PairingRes, type VaultInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Chip,
  Drawer,
  Label,
  ListBox,
  SearchField,
  Select,
  Spinner,
  Table,
  Tabs,
} from '@heroui/react';
import { ExternalLink, MonitorSmartphone, QrCode, RefreshCw, Search, ShieldOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtDate, session, vaults } from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { IconButton } from '../components/IconButton.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

type DeviceFilter = 'all' | 'active' | 'revoked';

export function DevicesPage({ v }: { v: VaultInfo }) {
  const { confirm } = useApp();
  const isAdmin = !v.role || v.role === 'admin';
  const canWrite = v.role !== 'read';

  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<DeviceFilter>('all');

  // Pair drawer
  const [pairOpen, setPairOpen] = useState(false);
  const [pairRole, setPairRole] = useState<'write' | 'read'>(canWrite ? 'write' : 'read');
  const [pairing, setPairing] = useState<PairingRes | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const qrUrlRef = useRef<string | null>(null);

  const revokeQr = useCallback(() => {
    if (qrUrlRef.current) {
      URL.revokeObjectURL(qrUrlRef.current);
      qrUrlRef.current = null;
    }
    setQrUrl(null);
  }, []);

  useEffect(() => () => revokeQr(), [revokeQr]);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      setDevices(await vaults.devices(v.id));
    });
  }, [v.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const issueCode = useCallback(
    async (role: 'write' | 'read') => {
      setPairBusy(true);
      await runGuarded(async () => {
        const p = await vaults.pairing(v.id, role);
        const qr = await fetch(`/v1/vaults/${v.id}/pairing/${p.code}/qr.svg`, {
          headers: {
            'x-protocol-version': '1',
            authorization: `Bearer ${session.token ?? ''}`,
          },
        });
        revokeQr();
        const url = URL.createObjectURL(await qr.blob());
        qrUrlRef.current = url;
        setPairing(p);
        setQrUrl(url);
      });
      setPairBusy(false);
    },
    [revokeQr, v.id],
  );

  const openPairDrawer = () => {
    const initialRole: 'write' | 'read' = canWrite ? 'write' : 'read';
    setPairRole(initialRole);
    setPairing(null);
    revokeQr();
    setPairOpen(true);
    void issueCode(initialRole);
  };

  const filtered = useMemo(() => {
    if (!devices) return [];
    const q = query.trim().toLowerCase();
    return devices.filter((d) => {
      if (filter === 'active' && d.revoked) return false;
      if (filter === 'revoked' && !d.revoked) return false;
      if (q && !d.name.toLowerCase().includes(q) && !d.platform.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [devices, filter, query]);

  return (
    <div>
      <PageHeader
        title={wt('tabs.devices')}
        subtitle={wt('devices.subtitle')}
        actions={
          <Button variant="primary" onPress={openPairDrawer}>
            <QrCode className="size-4" />
            {wt('devices.pairCodeBtn')}
          </Button>
        }
      />

      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-3">
          <SearchField value={query} onChange={setQuery} className="w-full sm:max-w-xs">
            <Label className="sr-only">{wt('common.search')}</Label>
            <SearchField.Group>
              <SearchField.SearchIcon />
              <SearchField.Input placeholder={wt('common.searchPh')} data-search-input="true" />
              <SearchField.ClearButton />
            </SearchField.Group>
          </SearchField>

          <Tabs
            selectedKey={filter}
            onSelectionChange={(k) => setFilter(String(k) as DeviceFilter)}
          >
            <Tabs.ListContainer>
              <Tabs.List aria-label={wt('devices.role')}>
                <Tabs.Tab id="all">
                  {wt('devices.filterAll')}
                  <Tabs.Indicator />
                </Tabs.Tab>
                <Tabs.Tab id="active">
                  {wt('devices.filterActive')}
                  <Tabs.Indicator />
                </Tabs.Tab>
                <Tabs.Tab id="revoked">
                  {wt('devices.filterRevoked')}
                  <Tabs.Indicator />
                </Tabs.Tab>
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
        </div>

        <IconButton label={wt('common.refresh')} onPress={() => void load()}>
          <RefreshCw className="size-4" />
        </IconButton>
      </div>

      {devices === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : devices.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<MonitorSmartphone className="size-6" />}
            title={wt('devices.emptyTitle')}
            description={wt('devices.emptyDesc')}
            action={
              <Button variant="primary" onPress={openPairDrawer}>
                <QrCode className="size-4" />
                {wt('devices.pairCodeBtn')}
              </Button>
            }
          />
        </Card>
      ) : filtered.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Search className="size-6" />}
            title={wt('vaults.filteredEmptyTitle')}
            description={wt('vaults.filteredEmptyDesc')}
            action={
              <Button
                size="sm"
                variant="secondary"
                onPress={() => {
                  setQuery('');
                  setFilter('all');
                }}
              >
                {wt('common.clearFilters')}
              </Button>
            }
          />
        </Card>
      ) : (
        <Table variant="secondary" className="border border-border rounded-2xl bg-surface overflow-hidden">
          <Table.ScrollContainer>
            <Table.Content aria-label={wt('tabs.devices')}>
              <Table.Header>
                <Table.Column isRowHeader>{wt('devices.name')}</Table.Column>
                <Table.Column>{wt('devices.platform')}</Table.Column>
                <Table.Column>{wt('devices.role')}</Table.Column>
                <Table.Column>{wt('devices.lastSync')}</Table.Column>
                <Table.Column>seq</Table.Column>
                <Table.Column className="text-right">{''}</Table.Column>
              </Table.Header>
              <Table.Body>
                {filtered.map((d) => (
                  <Table.Row key={d.id} id={d.id}>
                    <Table.Cell>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{d.name}</span>
                        {d.revoked ? (
                          <Chip size="sm" variant="secondary">
                            {wt('devices.revokedTag')}
                          </Chip>
                        ) : null}
                      </div>
                    </Table.Cell>
                    <Table.Cell>{d.platform}</Table.Cell>
                    <Table.Cell>
                      {!d.revoked && isAdmin ? (
                        <Select
                          aria-label={wt('devices.role')}
                          value={d.role === 'read' ? 'read' : 'write'}
                          onChange={(k) => {
                            if (!k) return;
                            const next = String(k) === 'read' ? 'read' : 'write';
                            if (next === d.role) return;
                            void runGuarded(async () => {
                              await vaults.setDeviceRole(v.id, d.id, next);
                              await load();
                            });
                          }}
                          className="min-w-[132px]"
                        >
                          <Select.Trigger>
                            <Select.Value />
                            <Select.Indicator />
                          </Select.Trigger>
                          <Select.Popover>
                            <ListBox>
                              <ListBox.Item id="write" textValue={wt('devices.roleWrite')}>
                                {wt('devices.roleWrite')}
                                <ListBox.ItemIndicator />
                              </ListBox.Item>
                              <ListBox.Item id="read" textValue={wt('devices.roleRead')}>
                                {wt('devices.roleRead')}
                                <ListBox.ItemIndicator />
                              </ListBox.Item>
                            </ListBox>
                          </Select.Popover>
                        </Select>
                      ) : (
                        <Chip
                          size="sm"
                          color={d.role === 'read' ? 'default' : 'accent'}
                          variant={d.role === 'read' ? 'secondary' : 'soft'}
                        >
                          {d.role ?? 'write'}
                        </Chip>
                      )}
                    </Table.Cell>
                    <Table.Cell className="text-muted tabular-nums">
                      {fmtDate(d.lastSeenAt)}
                    </Table.Cell>
                    <Table.Cell className="text-muted tabular-nums">{d.lastSeq}</Table.Cell>
                    <Table.Cell className="text-right">
                      {!d.revoked && isAdmin ? (
                        <Button
                          size="sm"
                          variant="danger-soft"
                          onPress={() => {
                            void (async () => {
                              if (
                                !(await confirm({
                                  title: wt('devices.revokeTitle', { name: d.name }),
                                  body: wt('devices.revokeBody'),
                                  confirmLabel: wt('devices.revokeBtn'),
                                  danger: true,
                                }))
                              )
                                return;
                              await runGuarded(async () => {
                                await vaults.revoke(v.id, d.id);
                                await load();
                              });
                            })();
                          }}
                        >
                          <ShieldOff className="size-3.5" />
                          {wt('devices.revokeBtn')}
                        </Button>
                      ) : null}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
          <Table.Footer className="text-muted border-t border-border px-4 py-2.5 text-xs">
            {wt('common.itemsCount', { shown: filtered.length, total: devices.length })}
          </Table.Footer>
        </Table>
      )}

      <Drawer
        isOpen={pairOpen}
        onOpenChange={(open) => {
          setPairOpen(open);
          if (!open) revokeQr();
        }}
      >
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="right">
            <Drawer.Dialog className="sm:w-[440px]">
              <Drawer.Header className="flex items-start justify-between gap-2">
                <div>
                  <Drawer.Heading>{wt('devices.pairDrawerTitle')}</Drawer.Heading>
                  <p className="text-muted mt-1 text-xs">{wt('devices.pairDrawerSub')}</p>
                </div>
                <Drawer.CloseTrigger />
              </Drawer.Header>
              <Drawer.Body className="space-y-4">
                <Select
                  value={pairRole}
                  isDisabled={!canWrite}
                  onChange={(k) => {
                    if (!k) return;
                    const next = String(k) === 'read' ? 'read' : 'write';
                    setPairRole(next);
                    void issueCode(next);
                  }}
                  fullWidth
                >
                  <Label>{wt('devices.pairRoleLabel')}</Label>
                  <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      {canWrite ? (
                        <ListBox.Item id="write" textValue={wt('devices.pairRoleWrite')}>
                          {wt('devices.pairRoleWrite')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ) : null}
                      <ListBox.Item id="read" textValue={wt('devices.pairRoleRead')}>
                        {wt('devices.pairRoleRead')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    </ListBox>
                  </Select.Popover>
                </Select>

                {pairBusy && !pairing ? (
                  <div className="flex justify-center py-8">
                    <Spinner />
                  </div>
                ) : pairing ? (
                  <div className="space-y-4">
                    {qrUrl ? (
                      <div className="flex justify-center">
                        <div className="qr-pad">
                          <img src={qrUrl} width={168} height={168} alt="QR" />
                        </div>
                      </div>
                    ) : null}

                    <div className="bg-surface-secondary border-border flex items-center justify-between gap-2 rounded-xl border p-3">
                      <code className="font-mono text-lg font-bold tracking-widest">
                        {pairing.code}
                      </code>
                      <CopyButton text={pairing.code} />
                    </div>

                    <p className="text-muted text-xs">
                      {wt('devices.ttlNote', { date: fmtDate(pairing.expiresAt) })}
                    </p>

                    <a
                      href={obsidianPairLink(location.origin, pairing.code)}
                      className="bg-accent text-accent-foreground inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium transition-opacity hover:opacity-90"
                    >
                      {wt('devices.openObsidian')}
                    </a>

                    <div className="bg-surface-secondary border-border flex items-center justify-between gap-2 rounded-xl border px-3 py-2">
                      <code className="text-muted truncate font-mono text-xs">
                        {location.origin}
                      </code>
                      <CopyButton text={location.origin} />
                    </div>

                    <p className="text-muted text-xs leading-relaxed">{wt('devices.manualHint')}</p>

                    <p className="text-muted text-xs">
                      {wt('devices.installHint')}{' '}
                      <a
                        href={GUIDE_PLUGIN_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-accent inline-flex items-center gap-1 hover:underline"
                      >
                        <span>{wt('devices.installLink')}</span>
                        <ExternalLink className="size-3" />
                      </a>
                    </p>
                  </div>
                ) : null}
              </Drawer.Body>
              <Drawer.Footer className="flex justify-between gap-2">
                <Button
                  variant="secondary"
                  isDisabled={pairBusy}
                  onPress={() => void issueCode(pairRole)}
                >
                  <RefreshCw className={`size-4 ${pairBusy ? 'animate-spin' : ''}`} />
                  {wt('devices.generateNewCode')}
                </Button>
                <Button
                  variant="primary"
                  onPress={() => {
                    setPairOpen(false);
                    revokeQr();
                  }}
                >
                  {wt('common.close')}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
