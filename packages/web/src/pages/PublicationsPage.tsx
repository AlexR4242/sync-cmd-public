import type { Publication, PublicationListRes, VaultInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Chip,
  Drawer,
  Input,
  Label,
  ListBox,
  Select,
  Spinner,
  Switch,
  Table,
  TextField,
  toast,
} from '@heroui/react';
import { Check, ExternalLink, Globe } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fmtDate, vaults } from '../api.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

export function PublicationsPage({ v }: { v: VaultInfo }) {
  const { confirm } = useApp();
  const canWrite = v.role !== 'read';
  const [res, setRes] = useState<PublicationListRes | null>(null);

  // Edit drawer
  const [editing, setEditing] = useState<Publication | null>(null);
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [desc, setDesc] = useState('');
  const [ttl, setTtl] = useState('never');
  const [robotsIndex, setRobotsIndex] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      setRes(await vaults.publications(v.id));
    });
  }, [v.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const openEditor = (p: Publication) => {
    setEditing(p);
    setTitle(p.title ?? '');
    setSlug(p.slug ?? '');
    setDesc(p.description ?? '');
    setTtl(p.expiresAt ? 'keep' : 'never');
    setRobotsIndex(p.robotsIndex);
  };

  const handleSave = async () => {
    if (!editing || saving) return;
    await runGuarded(async () => {
      setSaving(true);
      try {
        const ttlMap: Record<string, number> = {
          '1d': 86_400_000,
          '7d': 7 * 86_400_000,
          '30d': 30 * 86_400_000,
          '90d': 90 * 86_400_000,
        };
        const patch: Record<string, unknown> = {
          title: title.trim() || null,
          description: desc.trim() || null,
          slug: slug.trim() || null,
          robotsIndex,
        };
        if (ttl === 'never') patch.expiresAt = null;
        else if (ttlMap[ttl]) patch.expiresAt = Date.now() + ttlMap[ttl]!;
        await vaults.patchPublication(v.id, editing.id, patch);
        toast.success(wt('pub.savedToast'));
        setEditing(null);
        await load();
      } finally {
        setSaving(false);
      }
    });
  };

  const stateText = (p: Publication) => {
    const base =
      p.status === 'ok'
        ? wt('pub.notesCount', { n: p.notes })
        : p.status === 'missing'
          ? wt('pub.missingPath')
          : wt('pub.hiddenState');
    const exp = p.expiresAt
      ? p.expiresAt <= Date.now()
        ? ` · ${wt('pub.expired')}`
        : ` · ${wt('pub.until', { date: fmtDate(p.expiresAt) })}`
      : '';
    return `${base}${exp}${p.robotsIndex ? ' · index' : ''}`;
  };

  return (
    <div>
      <PageHeader title={wt('tabs.publications')} subtitle={wt('pub.subtitle')} />

      {res === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : !res.enabled ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Globe className="size-6" />}
            title={wt('pub.disabledTitle')}
            description={wt(res.reason === 'e2ee' ? 'pub.e2ee' : 'pub.noDomain')}
          />
        </Card>
      ) : res.publications.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Globe className="size-6" />}
            title={wt('pub.emptyTitle')}
            description={wt('pub.emptyDesc')}
          />
        </Card>
      ) : (
        <Table variant="secondary" className="border border-border rounded-2xl bg-surface overflow-hidden">
          <Table.ScrollContainer>
            <Table.Content aria-label={wt('tabs.publications')}>
              <Table.Header>
                <Table.Column isRowHeader>{wt('pub.colItem')}</Table.Column>
                <Table.Column>{wt('pub.colLink')}</Table.Column>
                <Table.Column>{wt('pub.colPass')}</Table.Column>
                <Table.Column>{wt('pub.colState')}</Table.Column>
                <Table.Column>{wt('pub.colCreated')}</Table.Column>
                <Table.Column className="text-right">{''}</Table.Column>
              </Table.Header>
              <Table.Body>
                {res.publications.map((p) => {
                  const kindLabel = wt(p.kind === 'folder' ? 'pub.folder' : 'pub.note');
                  return (
                    <Table.Row key={p.id} id={p.id}>
                      <Table.Cell className="font-medium">
                        {`${kindLabel} «${p.title || p.path}»`}
                      </Table.Cell>
                      <Table.Cell>
                        <a
                          href={p.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-accent inline-flex items-center gap-1 hover:underline"
                        >
                          <span>{p.slug || wt('common.open')}</span>
                          <ExternalLink className="size-3.5" />
                        </a>
                      </Table.Cell>
                      <Table.Cell>
                        <Chip
                          size="sm"
                          color={p.hasPassword ? 'default' : 'success'}
                          variant={p.hasPassword ? 'secondary' : 'soft'}
                        >
                          {wt(p.hasPassword ? 'pub.withPass' : 'pub.noPass')}
                        </Chip>
                      </Table.Cell>
                      <Table.Cell className="text-muted tabular-nums text-xs">
                        {stateText(p)}
                      </Table.Cell>
                      <Table.Cell className="text-muted tabular-nums text-xs">
                        {fmtDate(p.createdAt)}
                      </Table.Cell>
                      <Table.Cell>
                        {canWrite ? (
                          <div className="flex justify-end gap-1.5">
                            <Button size="sm" variant="secondary" onPress={() => openEditor(p)}>
                              {wt('pub.configure')}
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              onPress={() => {
                                void (async () => {
                                  if (
                                    !(await confirm({
                                      title: wt('pub.rotateTitle', { path: p.path }),
                                      body: wt('pub.rotateBody'),
                                      confirmLabel: wt('pub.rotate'),
                                    }))
                                  )
                                    return;
                                  await runGuarded(async () => {
                                    await vaults.rotatePublication(v.id, p.id);
                                    await load();
                                  });
                                })();
                              }}
                            >
                              {wt('pub.rotate')}
                            </Button>
                            <Button
                              size="sm"
                              variant="danger-soft"
                              onPress={() => {
                                void (async () => {
                                  if (
                                    !(await confirm({
                                      title: wt('pub.unpublishTitle', { path: p.path }),
                                      body: wt('pub.unpublishBody'),
                                      confirmLabel: wt('pub.unpublish'),
                                      danger: true,
                                    }))
                                  )
                                    return;
                                  await runGuarded(async () => {
                                    await vaults.unpublish(v.id, p.id);
                                    await load();
                                  });
                                })();
                              }}
                            >
                              {wt('pub.unpublish')}
                            </Button>
                          </div>
                        ) : null}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
          <Table.Footer className="text-muted border-t border-border px-4 py-2.5 text-xs">
            {wt('common.itemsCount', {
              shown: res.publications.length,
              total: res.publications.length,
            })}
          </Table.Footer>
        </Table>
      )}

      <Drawer
        isOpen={Boolean(editing)}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="right">
            <Drawer.Dialog className="sm:w-[440px]">
              <Drawer.Header className="flex items-start justify-between gap-2">
                <div>
                  <Drawer.Heading>{wt('pub.editTitle')}</Drawer.Heading>
                  {editing ? (
                    <p className="text-muted mt-1 text-xs">{wt('pub.editSub', { path: editing.path })}</p>
                  ) : null}
                </div>
                <Drawer.CloseTrigger />
              </Drawer.Header>
              <Drawer.Body className="space-y-4">
                <TextField value={title} onChange={setTitle} fullWidth>
                  <Label>{`${wt('pub.titleLabel')} (${wt('common.optional')})`}</Label>
                  <Input fullWidth autoFocus placeholder={wt('pub.titlePh')} />
                </TextField>

                <TextField value={slug} onChange={setSlug} fullWidth>
                  <Label>{`${wt('pub.slugLabel')} (${wt('common.optional')})`}</Label>
                  <Input fullWidth spellCheck={false} placeholder={wt('pub.slugPh')} />
                </TextField>

                <TextField value={desc} onChange={setDesc} fullWidth>
                  <Label>{`${wt('pub.descLabel')} (${wt('common.optional')})`}</Label>
                  <Input fullWidth placeholder={wt('pub.descPh')} />
                </TextField>

                <Select
                  value={ttl}
                  onChange={(k) => setTtl(k ? String(k) : 'never')}
                  fullWidth
                >
                  <Label>{wt('pub.ttlLabel')}</Label>
                  <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      {editing?.expiresAt ? (
                        <ListBox.Item
                          id="keep"
                          textValue={wt('pub.until', { date: fmtDate(editing.expiresAt) })}
                        >
                          {wt('pub.until', { date: fmtDate(editing.expiresAt) })}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      ) : null}
                      <ListBox.Item id="never" textValue={wt('pub.ttlNever')}>
                        {wt('pub.ttlNever')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                      <ListBox.Item id="1d" textValue={wt('pub.ttl1d')}>
                        {wt('pub.ttl1d')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                      <ListBox.Item id="7d" textValue={wt('pub.ttl7d')}>
                        {wt('pub.ttl7d')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                      <ListBox.Item id="30d" textValue={wt('pub.ttl30d')}>
                        {wt('pub.ttl30d')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                      <ListBox.Item id="90d" textValue={wt('pub.ttl90d')}>
                        {wt('pub.ttl90d')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    </ListBox>
                  </Select.Popover>
                </Select>

                <div className="bg-surface-secondary border-border rounded-xl border p-3.5">
                  <Switch isSelected={robotsIndex} onChange={setRobotsIndex}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('pub.robots')}</Label>
                    </Switch.Content>
                  </Switch>
                </div>
              </Drawer.Body>
              <Drawer.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={() => setEditing(null)}>
                  {wt('common.cancel')}
                </Button>
                <Button variant="primary" isDisabled={saving} onPress={() => void handleSave()}>
                  <Check className="size-4" />
                  {wt('common.save')}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
