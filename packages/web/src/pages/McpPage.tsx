import {
  mcpPermissionsForScope,
  mcpScopeFromPermissions,
  type CreateMcpTokenRes,
  type McpPermissions,
  type McpTokenInfo,
  type VaultInfo,
} from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Chip,
  Description,
  Drawer,
  FieldError,
  Input,
  Label,
  ListBox,
  Select,
  Spinner,
  Switch,
  Table,
  Tabs,
  TextField,
  toast,
} from '@heroui/react';
import { Check, Cpu, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { fmtDate, vaults } from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt, type WebI18nKey } from '../i18n.js';
import { runGuarded, showErrorToast, useApp } from '../lib/appContext.js';

type McpFilter = 'all' | 'active' | 'revoked';

const PERM_KEYS: (keyof McpPermissions)[] = ['read', 'create', 'edit', 'move', 'delete'];

const PERM_LABELS: Record<
  keyof McpPermissions,
  { title: WebI18nKey; hint: WebI18nKey; badge: WebI18nKey; color: 'default' | 'accent' | 'warning' | 'danger' }
> = {
  read: { title: 'mcp.permRead', hint: 'mcp.permReadHint', badge: 'mcp.badgeRead', color: 'default' },
  create: { title: 'mcp.permCreate', hint: 'mcp.permCreateHint', badge: 'mcp.badgeCreate', color: 'accent' },
  edit: { title: 'mcp.permEdit', hint: 'mcp.permEditHint', badge: 'mcp.badgeEdit', color: 'accent' },
  move: { title: 'mcp.permMove', hint: 'mcp.permMoveHint', badge: 'mcp.badgeMove', color: 'warning' },
  delete: { title: 'mcp.permDelete', hint: 'mcp.permDeleteHint', badge: 'mcp.badgeDelete', color: 'danger' },
};

function PermChips({ p }: { p: McpPermissions }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {PERM_KEYS.map((key) => {
        if (!p[key]) return null;
        const meta = PERM_LABELS[key];
        return (
          <Chip
            key={key}
            size="sm"
            color={meta.color}
            variant={meta.color === 'default' ? 'secondary' : 'soft'}
          >
            {wt(meta.badge)}
          </Chip>
        );
      })}
    </div>
  );
}

export function McpPage({ v }: { v: VaultInfo }) {
  const { confirm } = useApp();
  const endpoint = `${location.origin}/mcp`;

  const [tokens, setTokens] = useState<McpTokenInfo[] | null>(null);
  const [filter, setFilter] = useState<McpFilter>('active');

  // Drawer state (null = closed)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<McpTokenInfo | null>(null);
  const [createdToken, setCreatedToken] = useState<CreateMcpTokenRes | null>(null);

  const [name, setName] = useState('Claude');
  const [touchedName, setTouchedName] = useState(false);
  const [prefix, setPrefix] = useState('');
  const [ttl, setTtl] = useState('never');
  const [perms, setPerms] = useState<McpPermissions>(() => mcpPermissionsForScope('write'));
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      setTokens(await vaults.mcpTokens(v.id));
    });
  }, [v.id]);

  useEffect(() => {
    if (!v.e2ee) void load();
  }, [load, v.e2ee]);

  const openDrawer = (editToken?: McpTokenInfo) => {
    setEditing(editToken ?? null);
    setCreatedToken(null);
    setName(editToken?.name ?? 'Claude');
    setTouchedName(false);
    setPrefix(editToken?.pathPrefix ?? '');
    setTtl(editToken?.expiresAt ? 'keep' : 'never');
    setPerms(editToken ? { ...editToken.permissions } : mcpPermissionsForScope('write'));
    setDrawerOpen(true);
  };

  const filtered = useMemo(() => {
    if (!tokens) return [];
    return tokens.filter((t) => {
      if (filter === 'active') return !t.revoked;
      if (filter === 'revoked') return t.revoked;
      return true;
    });
  }, [filter, tokens]);

  if (v.e2ee) {
    return (
      <div>
        <PageHeader title={wt('mcp.title')} subtitle={wt('mcp.subtitle')} />
        <Card className="border border-border">
          <EmptyBox
            icon={<Cpu className="size-6" />}
            title={wt('mcp.title')}
            description={wt('mcp.e2eeDesc')}
          />
        </Card>
      </div>
    );
  }

  const activePreset = mcpScopeFromPermissions(perms);
  const nameErr = touchedName && !name.trim() ? wt('mcp.errNoName') : null;

  const handleSave = async () => {
    setTouchedName(true);
    if (busy || !name.trim()) return;
    if (!Object.values(perms).some(Boolean)) {
      showErrorToast(new Error(wt('mcp.errNoPerms')));
      return;
    }

    await runGuarded(async () => {
      setBusy(true);
      try {
        const days = Number(ttl);
        const nextExp =
          ttl === 'keep'
            ? undefined
            : ttl === 'never'
              ? null
              : Date.now() + days * 86_400_000;

        if (editing) {
          const updated = await vaults.patchMcpToken(v.id, editing.id, {
            name: name.trim(),
            scope: mcpScopeFromPermissions(perms),
            permissions: perms,
            pathPrefix: prefix.trim() || null,
            ...(nextExp !== undefined ? { expiresAt: nextExp } : {}),
          });
          toast.success(wt('mcp.updatedToast', { name: updated.name }));
          setDrawerOpen(false);
          await load();
          return;
        }

        const created = await vaults.createMcpToken(v.id, {
          name: name.trim(),
          scope: mcpScopeFromPermissions(perms),
          permissions: perms,
          pathPrefix: prefix.trim() || null,
          expiresAt: nextExp ?? null,
        });
        await load();
        setCreatedToken(created);
      } finally {
        setBusy(false);
      }
    });
  };

  const snippet = createdToken
    ? JSON.stringify(
        {
          mcpServers: {
            'sync-cmd': {
              type: 'http',
              url: endpoint,
              headers: { Authorization: `Bearer ${createdToken.token}` },
            },
          },
        },
        null,
        2,
      )
    : '';

  return (
    <div>
      <PageHeader
        title={wt('mcp.title')}
        subtitle={wt('mcp.subtitle')}
        actions={
          <Button variant="primary" onPress={() => openDrawer()}>
            <Plus className="size-4" />
            {wt('mcp.createBtn')}
          </Button>
        }
      />

      <Card className="mb-4 border border-border">
        <Card.Content className="space-y-2 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              <span className="text-muted">{`${wt('mcp.endpointLabel')}:`}</span>
              <code className="bg-surface-secondary border-border rounded-lg border px-2 py-0.5 font-mono text-xs break-all">
                {endpoint}
              </code>
            </div>
            <CopyButton text={endpoint} label={wt('mcp.copyUrl')} />
          </div>
          <p className="text-muted text-xs">{wt('mcp.guardNote')}</p>
        </Card.Content>
      </Card>

      <div className="mb-4">
        <Tabs selectedKey={filter} onSelectionChange={(k) => setFilter(String(k) as McpFilter)}>
          <Tabs.ListContainer>
            <Tabs.List aria-label={wt('mcp.colScope')}>
              <Tabs.Tab id="active">
                {wt('mcp.filterActive')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="revoked">
                {wt('mcp.filterRevoked')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="all">
                {wt('mcp.filterAll')}
                <Tabs.Indicator />
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>
        </Tabs>
      </div>

      {tokens === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : tokens.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Cpu className="size-6" />}
            title={wt('mcp.empty')}
            description={wt('mcp.emptyDesc')}
            action={
              <Button variant="primary" onPress={() => openDrawer()}>
                <Plus className="size-4" />
                {wt('mcp.createBtn')}
              </Button>
            }
          />
        </Card>
      ) : filtered.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Cpu className="size-6" />}
            title={wt('vaults.filteredEmptyTitle')}
            description={wt('vaults.filteredEmptyDesc')}
            action={
              <Button size="sm" variant="secondary" onPress={() => setFilter('all')}>
                {wt('common.clearFilters')}
              </Button>
            }
          />
        </Card>
      ) : (
        <Table variant="secondary" className="border border-border rounded-2xl bg-surface overflow-hidden">
          <Table.ScrollContainer>
            <Table.Content aria-label={wt('mcp.title')}>
              <Table.Header>
                <Table.Column isRowHeader>{wt('mcp.colName')}</Table.Column>
                <Table.Column>{wt('mcp.colScope')}</Table.Column>
                <Table.Column>{wt('mcp.colPrefix')}</Table.Column>
                <Table.Column>{wt('mcp.colUsed')}</Table.Column>
                <Table.Column>{wt('mcp.colExpires')}</Table.Column>
                <Table.Column className="text-right">{''}</Table.Column>
              </Table.Header>
              <Table.Body>
                {filtered.map((t) => (
                  <Table.Row key={t.id} id={t.id}>
                    <Table.Cell>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{t.name}</span>
                        {t.revoked ? (
                          <Chip size="sm" variant="secondary">
                            {wt('mcp.revoked')}
                          </Chip>
                        ) : null}
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      <PermChips p={t.permissions} />
                    </Table.Cell>
                    <Table.Cell>
                      {t.pathPrefix ? (
                        <code className="bg-surface-secondary rounded px-1.5 py-0.5 font-mono text-xs">
                          {t.pathPrefix}
                        </code>
                      ) : (
                        <span className="text-muted text-xs">{wt('mcp.allVault')}</span>
                      )}
                    </Table.Cell>
                    <Table.Cell className="text-muted tabular-nums text-xs">
                      {fmtDate(t.lastUsedAt)}
                    </Table.Cell>
                    <Table.Cell className="text-muted tabular-nums text-xs">
                      {t.expiresAt ? fmtDate(t.expiresAt) : '—'}
                    </Table.Cell>
                    <Table.Cell>
                      {!t.revoked ? (
                        <div className="flex justify-end gap-1.5">
                          <Button size="sm" variant="secondary" onPress={() => openDrawer(t)}>
                            {wt('mcp.editBtn')}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger-soft"
                            onPress={() => {
                              void (async () => {
                                if (
                                  !(await confirm({
                                    title: wt('mcp.revokeTitle', { name: t.name }),
                                    body: wt('mcp.revokeBody'),
                                    confirmLabel: wt('mcp.revokeBtn'),
                                    danger: true,
                                  }))
                                )
                                  return;
                                await runGuarded(async () => {
                                  await vaults.revokeMcpToken(v.id, t.id);
                                  await load();
                                });
                              })();
                            }}
                          >
                            {wt('mcp.revokeBtn')}
                          </Button>
                        </div>
                      ) : null}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
          <Table.Footer className="text-muted border-t border-border px-4 py-2.5 text-xs">
            {wt('common.itemsCount', { shown: filtered.length, total: tokens.length })}
          </Table.Footer>
        </Table>
      )}

      <Drawer
        isOpen={drawerOpen}
        onOpenChange={(open) => {
          setDrawerOpen(open);
          if (!open) setCreatedToken(null);
        }}
      >
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="right">
            <Drawer.Dialog className="sm:w-[480px]">
              <Drawer.Header className="flex items-start justify-between gap-2">
                <div>
                  <Drawer.Heading>
                    {createdToken
                      ? wt('mcp.createdTitle', { name: createdToken.name })
                      : editing
                        ? wt('mcp.editTitle', { name: editing.name })
                        : wt('mcp.createTitle')}
                  </Drawer.Heading>
                  {!createdToken && editing ? (
                    <p className="text-muted mt-1 text-xs">{wt('mcp.editSub')}</p>
                  ) : null}
                </div>
                <Drawer.CloseTrigger />
              </Drawer.Header>

              {createdToken ? (
                <>
                  <Drawer.Body className="space-y-4">
                    <p className="text-muted text-sm">{wt('mcp.createdWarn')}</p>
                    <PermChips p={createdToken.permissions} />
                    <div className="bg-surface-secondary border-border space-y-2 rounded-xl border p-3.5">
                      <code className="block font-mono text-xs break-all select-all">
                        {createdToken.token}
                      </code>
                      <CopyButton text={createdToken.token} label={wt('mcp.copyToken')} />
                    </div>
                    <div className="space-y-2">
                      <div className="text-foreground text-sm font-medium">
                        {wt('mcp.configHint')}
                      </div>
                      <pre className="bg-surface-secondary border-border overflow-x-auto rounded-xl border p-3 font-mono text-xs leading-relaxed">
                        {snippet}
                      </pre>
                      <CopyButton text={snippet} label={wt('mcp.copyJson')} />
                    </div>
                  </Drawer.Body>
                  <Drawer.Footer className="flex justify-end">
                    <Button variant="primary" onPress={() => setDrawerOpen(false)}>
                      {wt('common.done')}
                    </Button>
                  </Drawer.Footer>
                </>
              ) : (
                <>
                  <Drawer.Body className="space-y-4">
                    <TextField
                      value={name}
                      onChange={setName}
                      isInvalid={Boolean(nameErr)}
                      isRequired
                      fullWidth
                    >
                      <Label>{wt('mcp.nameLabel')}</Label>
                      <Input
                        fullWidth
                        autoFocus
                        autoComplete="off"
                        placeholder={wt('mcp.namePh')}
                        onBlur={() => setTouchedName(true)}
                      />
                      {nameErr ? <FieldError>{nameErr}</FieldError> : null}
                    </TextField>

                    <div className="space-y-1.5">
                      <span className="text-foreground text-sm font-medium">
                        {wt('mcp.presetLabel')}
                      </span>
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label={wt('mcp.presetLabel')}>
                        {(
                          [
                            ['read', 'mcp.presetRead'],
                            ['write', 'mcp.presetWrite'],
                            ['full', 'mcp.presetFull'],
                          ] as const
                        ).map(([presetKey, labelKey]) => (
                          <Button
                            key={presetKey}
                            size="sm"
                            variant={activePreset === presetKey ? 'primary' : 'secondary'}
                            onPress={() => setPerms(mcpPermissionsForScope(presetKey))}
                          >
                            {wt(labelKey)}
                          </Button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <span className="text-foreground text-sm font-medium">
                        {wt('mcp.permsGroupLabel')}
                      </span>
                      <div className="space-y-2">
                        {PERM_KEYS.map((key) => {
                          const meta = PERM_LABELS[key];
                          const isDanger = key === 'delete';
                          return (
                            <div
                              key={key}
                              className={`rounded-xl border p-3 ${
                                isDanger
                                  ? 'border-danger/35 bg-danger/5'
                                  : 'border-border bg-surface-secondary'
                              }`}
                            >
                              <Switch
                                isSelected={perms[key]}
                                onChange={(sel) =>
                                  setPerms((prev) => ({ ...prev, [key]: sel }))
                                }
                              >
                                <Switch.Content>
                                  <Switch.Control>
                                    <Switch.Thumb />
                                  </Switch.Control>
                                  <Label>{wt(meta.title)}</Label>
                                </Switch.Content>
                                <Description>{wt(meta.hint)}</Description>
                              </Switch>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <TextField value={prefix} onChange={setPrefix} fullWidth>
                      <Label>{`${wt('mcp.prefixLabel')} (${wt('common.optional')})`}</Label>
                      <Input fullWidth autoComplete="off" placeholder={wt('mcp.prefixPh')} />
                      <Description>{wt('mcp.prefixHint')}</Description>
                    </TextField>

                    <Select
                      value={ttl}
                      onChange={(k) => setTtl(k ? String(k) : 'never')}
                      fullWidth
                    >
                      <Label>{wt('mcp.ttlLabel')}</Label>
                      <Select.Trigger>
                        <Select.Value />
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          {editing?.expiresAt ? (
                            <ListBox.Item
                              id="keep"
                              textValue={wt('mcp.ttlKeep', { date: fmtDate(editing.expiresAt) })}
                            >
                              {wt('mcp.ttlKeep', { date: fmtDate(editing.expiresAt) })}
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          ) : null}
                          <ListBox.Item id="never" textValue={wt('pub.ttlNever')}>
                            {wt('pub.ttlNever')}
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                          <ListBox.Item id="7" textValue={wt('pub.ttl7d')}>
                            {wt('pub.ttl7d')}
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                          <ListBox.Item id="30" textValue={wt('pub.ttl30d')}>
                            {wt('pub.ttl30d')}
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                          <ListBox.Item id="90" textValue={wt('pub.ttl90d')}>
                            {wt('pub.ttl90d')}
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        </ListBox>
                      </Select.Popover>
                    </Select>
                  </Drawer.Body>
                  <Drawer.Footer className="flex justify-end gap-2">
                    <Button variant="tertiary" onPress={() => setDrawerOpen(false)}>
                      {wt('common.cancel')}
                    </Button>
                    <Button variant="primary" isDisabled={busy} onPress={() => void handleSave()}>
                      {busy ? <Spinner size="sm" color="current" /> : <Check className="size-4" />}
                      {wt(editing ? 'common.save' : 'mcp.issueBtn')}
                    </Button>
                  </Drawer.Footer>
                </>
              )}
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
