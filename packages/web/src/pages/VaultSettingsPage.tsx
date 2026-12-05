import type { StatusRes, UsageRes, VaultInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Chip,
  Input,
  Label,
  Separator,
  Spinner,
  TextField,
  toast,
} from '@heroui/react';
import { AlertTriangle, Check, Lock, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fmtBytes, vaults } from '../api.js';
import { InlineEdit } from '../components/InlineEdit.js';
import { PageHeader } from '../components/PageHeader.js';
import { SettingsRow } from '../components/SettingsRow.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

export function VaultSettingsPage({
  v,
  onRenamed,
}: {
  v: VaultInfo;
  onRenamed: (nextName: string) => void;
}) {
  const { navigate, prompt, refreshVaults } = useApp();
  const isAdmin = !v.role || v.role === 'admin';

  const [st, setSt] = useState<StatusRes | null>(null);
  const [usage, setUsage] = useState<UsageRes | null>(null);
  const [textDays, setTextDays] = useState('');
  const [binaryVersions, setBinaryVersions] = useState('');
  const [binaryDays, setBinaryDays] = useState('');
  const [trashDays, setTrashDays] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      const [statusData, usageData] = await Promise.all([
        vaults.status(v.id),
        vaults.usage(v.id),
      ]);
      setSt(statusData);
      setUsage(usageData);
      setTextDays(String(statusData.retention.textDays));
      setBinaryVersions(String(statusData.retention.binaryVersions));
      setBinaryDays(String(statusData.retention.binaryDays));
      setTrashDays(String(statusData.retention.trashDays));
    });
  }, [v.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveRetention = async () => {
    if (saving) return;
    await runGuarded(async () => {
      setSaving(true);
      try {
        await vaults.patch(v.id, {
          retention: {
            textDays: Math.max(0, Number(textDays) || 0),
            binaryVersions: Math.max(0, Number(binaryVersions) || 0),
            binaryDays: Math.max(0, Number(binaryDays) || 0),
            trashDays: Math.max(0, Number(trashDays) || 0),
          },
        });
        toast.success(wt('disk.savedToast'));
        await load();
      } finally {
        setSaving(false);
      }
    });
  };

  const handleRemoveVault = async () => {
    const typed = await prompt({
      title: wt('vault.deleteTitle', { name: v.name }),
      body: wt('vault.deleteBody'),
      matchValue: v.name,
      confirmLabel: wt('vault.deleteBtn'),
      danger: true,
    });
    if (typed === null) return;
    await runGuarded(async () => {
      if (typed !== v.name) throw new Error(wt('vault.deleteMismatch'));
      const r = await vaults.remove(v.id, typed);
      toast.success(wt('vault.deletedToast', { name: v.name, bytes: fmtBytes(r.freedBytes) }), {
        timeout: 4500,
      });
      await refreshVaults();
      navigate('#/vaults');
    });
  };

  if (!st || !usage) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  const total = Math.max(1, usage.chunksBytes);
  const bars = [
    { label: wt('disk.latest'), value: usage.latestBytes, cls: 'bg-accent' },
    { label: wt('disk.textHist'), value: usage.textHistoryBytes, cls: 'bg-success' },
    { label: wt('disk.binHist'), value: usage.binaryHistoryBytes, cls: 'bg-warning' },
    { label: wt('disk.trash'), value: usage.trashBytes, cls: 'bg-muted/60' },
  ];

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title={wt('settings.title')} subtitle={wt('settings.subtitle')} />

      {/* General properties */}
      <Card className="border border-border">
        <Card.Header>
          <Card.Title>{wt('settings.generalTitle')}</Card.Title>
        </Card.Header>
        <Card.Content className="pt-0">
          <Separator />
          <SettingsRow
            label={wt('settings.vaultName')}
            description={isAdmin ? wt('settings.renameHint') : undefined}
          >
            {isAdmin ? (
              <InlineEdit
                value={v.name}
                ariaLabel={wt('settings.vaultName')}
                onSave={async (next) => {
                  const updated = await vaults.patch(v.id, { name: next });
                  onRenamed(updated.name);
                  void refreshVaults();
                  toast.success(wt('settings.renamedToast', { name: updated.name }));
                }}
              />
            ) : (
              <span className="text-foreground text-sm font-medium">{v.name}</span>
            )}
          </SettingsRow>
          <Separator />
          <SettingsRow label={wt('settings.encryption')}>
            <div className="flex flex-wrap items-center gap-3">
              {v.e2ee ? (
                <Chip size="sm" color="accent" variant="soft" className="gap-1">
                  <Lock className="size-3" />
                  E2EE
                </Chip>
              ) : (
                <Chip size="sm" variant="secondary">
                  {wt('vaults.plain')}
                </Chip>
              )}
              <span className="text-muted text-xs">
                {`${wt('settings.headSeq')}: `}
                <Chip size="sm" variant="secondary" className="tabular-nums">
                  {`seq ${v.headSeq}`}
                </Chip>
              </span>
            </div>
          </SettingsRow>
        </Card.Content>
      </Card>

      {/* Storage breakdown */}
      <Card className="border border-border">
        <Card.Header>
          <Card.Title>{wt('disk.breakdownTitle')}</Card.Title>
        </Card.Header>
        <Card.Content className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div
              className={`rounded-xl border p-4 ${
                st.level === 'stop'
                  ? 'border-danger/40 bg-danger/5'
                  : st.level === 'warn'
                    ? 'border-warning/40 bg-warning/5'
                    : 'border-border bg-surface-secondary'
              }`}
            >
              <div className="text-muted text-xs">
                {wt('disk.usageSummary', {
                  used: fmtBytes(st.dataBytes),
                  quota: fmtBytes(st.quotaBytes),
                })}
              </div>
              <div className="text-foreground tabular-nums mt-1 text-2xl font-semibold">
                {fmtBytes(st.dataBytes)}
              </div>
            </div>
            <div className="bg-surface-secondary border-border rounded-xl border p-4">
              <div className="text-muted text-xs">
                {wt('disk.freeServer', { free: fmtBytes(st.freeDiskBytes) })}
              </div>
              <div className="text-foreground tabular-nums mt-1 text-2xl font-semibold">
                {fmtBytes(st.freeDiskBytes)}
              </div>
            </div>
          </div>

          {st.warnings.length > 0 ? (
            <div className="space-y-1.5">
              {st.warnings.map((w, i) => (
                <div key={i} className="text-danger flex items-center gap-2 text-xs font-medium">
                  <AlertTriangle className="size-4 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="space-y-2.5 pt-1">
            {bars.map((b) => (
              <div key={b.label} className="flex items-center gap-3 text-sm">
                <span className="text-foreground w-40 shrink-0 text-xs">{b.label}</span>
                <div className="bg-surface-secondary h-2.5 flex-1 overflow-hidden rounded-full">
                  <div
                    className={`h-full rounded-full ${b.cls}`}
                    style={{ width: `${Math.max(1, (b.value / total) * 100)}%` }}
                  />
                </div>
                <span className="text-muted tabular-nums w-20 shrink-0 text-right text-xs">
                  {fmtBytes(b.value)}
                </span>
              </div>
            ))}
          </div>
        </Card.Content>
      </Card>

      {isAdmin ? (
        <>
          <Card className="border border-border">
            <Card.Header>
              <Card.Title>{wt('disk.retentionTitle')}</Card.Title>
            </Card.Header>
            <Card.Content className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <TextField value={textDays} onChange={setTextDays} fullWidth>
                  <Label>{wt('disk.textDays')}</Label>
                  <Input type="number" min={0} fullWidth />
                </TextField>
                <TextField value={binaryVersions} onChange={setBinaryVersions} fullWidth>
                  <Label>{wt('disk.binVersions')}</Label>
                  <Input type="number" min={0} fullWidth />
                </TextField>
                <TextField value={binaryDays} onChange={setBinaryDays} fullWidth>
                  <Label>{wt('disk.binDays')}</Label>
                  <Input type="number" min={0} fullWidth />
                </TextField>
                <TextField value={trashDays} onChange={setTrashDays} fullWidth>
                  <Label>{wt('disk.trashDays')}</Label>
                  <Input type="number" min={0} fullWidth />
                </TextField>
              </div>
              <Separator />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-muted text-xs">{wt('disk.retentionHint')}</span>
                <Button
                  variant="primary"
                  isDisabled={saving}
                  onPress={() => void handleSaveRetention()}
                >
                  <Check className="size-4" />
                  {wt('common.save')}
                </Button>
              </div>
            </Card.Content>
          </Card>

          <Card className="border-danger/40 border">
            <Card.Header>
              <Card.Title className="text-danger">{wt('settings.dangerTitle')}</Card.Title>
              <Card.Description>{wt('settings.dangerDesc')}</Card.Description>
            </Card.Header>
            <Card.Content>
              <Button variant="danger" onPress={() => void handleRemoveVault()}>
                <Trash2 className="size-4" />
                {wt('vault.deleteBtn')}
              </Button>
            </Card.Content>
          </Card>
        </>
      ) : null}
    </div>
  );
}
