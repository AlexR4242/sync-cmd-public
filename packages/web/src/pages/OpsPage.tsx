import type { OpsConfigPublic, OpsConfigUpdate, VaultInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Checkbox,
  Chip,
  Input,
  Label,
  ListBox,
  Select,
  Separator,
  Spinner,
  Switch,
  TextArea,
  TextField,
  toast,
} from '@heroui/react';
import {
  Activity,
  AlertTriangle,
  Check,
  HardDrive,
  RefreshCw,
  Server,
  ShieldAlert,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fmtBytes, fmtDate, ops, vaults } from '../api.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { PageHeader } from '../components/PageHeader.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { SettingsRow } from '../components/SettingsRow.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

export type OpsSection = 'backups' | 'storage' | 'alerts' | 'bot';

interface SecretValueState {
  value: string;
  clear: boolean;
}

function SecretField({
  label,
  srOnlyLabel,
  hasCurrent,
  state,
  onChange,
}: {
  label?: string;
  srOnlyLabel?: string;
  hasCurrent: boolean;
  state: SecretValueState;
  onChange: (next: SecretValueState) => void;
}) {
  return (
    <div className="space-y-2">
      <PasswordInput
        label={label}
        srOnlyLabel={srOnlyLabel}
        value={state.value}
        onChange={(value) => onChange({ ...state, value })}
        placeholder={hasCurrent ? wt('ops.secretKeep') : ''}
        autoComplete="new-password"
      />
      <Checkbox
        isSelected={state.clear}
        onChange={(clear) => onChange({ ...state, clear })}
      >
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          <span className="text-muted text-xs">{wt('ops.clearSecret')}</span>
        </Checkbox.Content>
      </Checkbox>
    </div>
  );
}

function readSecret(s: SecretValueState): string | null | undefined {
  if (s.clear) return null;
  return s.value ? s.value : undefined;
}

export function OpsPage({ section = 'backups' }: { section?: OpsSection }) {
  const { me, navigate } = useApp();
  const activeSec: OpsSection = (['backups', 'storage', 'alerts', 'bot'] as const).includes(section)
    ? section
    : 'backups';

  const [cfg, setCfg] = useState<OpsConfigPublic | null>(null);
  const [vaultList, setVaultList] = useState<VaultInfo[]>([]);

  // Backups
  const [bkEnabled, setBkEnabled] = useState(false);
  const [bkInterval, setBkInterval] = useState('24');
  const [bkRetention, setBkRetention] = useState('7');
  const [bkPass, setBkPass] = useState<SecretValueState>({ value: '', clear: false });
  const [bkStatusText, setBkStatusText] = useState('');

  // S3
  const [s3Enabled, setS3Enabled] = useState(false);
  const [s3Endpoint, setS3Endpoint] = useState('');
  const [s3Region, setS3Region] = useState('auto');
  const [s3Bucket, setS3Bucket] = useState('');
  const [s3Prefix, setS3Prefix] = useState('');
  const [s3Access, setS3Access] = useState('');
  const [s3Secret, setS3Secret] = useState<SecretValueState>({ value: '', clear: false });

  // Alerts
  const [alEnabled, setAlEnabled] = useState(false);
  const [alTgTok, setAlTgTok] = useState<SecretValueState>({ value: '', clear: false });
  const [alTgChat, setAlTgChat] = useState('');
  const [alWebhook, setAlWebhook] = useState('');
  const [alResultText, setAlResultText] = useState('');

  // Bot
  const [tbEnabled, setTbEnabled] = useState(false);
  const [tbTok, setTbTok] = useState<SecretValueState>({ value: '', clear: false });
  const [tbVaultId, setTbVaultId] = useState('');
  const [tbInbox, setTbInbox] = useState('Inbox');
  const [tbChats, setTbChats] = useState('');

  const [saving, setSaving] = useState(false);

  const hydrate = useCallback((c: OpsConfigPublic, vs: VaultInfo[]) => {
    setCfg(c);
    setVaultList(vs);

    setBkEnabled(c.backup.enabled);
    setBkInterval(String(c.backup.intervalHours));
    setBkRetention(String(c.backup.retentionCount));
    setBkPass({ value: '', clear: false });
    const info = c.backup.lastRunAt
      ? `${fmtDate(c.backup.lastRunAt)} · ${c.backup.lastFile ?? ''} ${c.backup.lastError ? `(${c.backup.lastError})` : ''}`
      : wt('ops.never');
    setBkStatusText(wt('ops.lastStatus', { info }));

    setS3Enabled(c.s3.enabled);
    setS3Endpoint(c.s3.endpoint);
    setS3Region(c.s3.region);
    setS3Bucket(c.s3.bucket);
    setS3Prefix(c.s3.prefix);
    setS3Access(c.s3.accessKey);
    setS3Secret({ value: '', clear: false });

    setAlEnabled(c.alerts.enabled);
    setAlTgTok({ value: '', clear: false });
    setAlTgChat(c.alerts.telegramChatId);
    setAlWebhook(c.alerts.webhookUrl);

    setTbEnabled(c.telegramBot.enabled);
    setTbTok({ value: '', clear: false });
    const plain = vs.filter((v) => !v.e2ee);
    setTbVaultId(c.telegramBot.vaultId ?? (plain.length === 1 ? plain[0]!.id : ''));
    setTbInbox(c.telegramBot.inboxDir);
    setTbChats(c.telegramBot.allowedChatIds.join('\n'));
  }, []);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      const [c, vs] = await Promise.all([ops.get(), vaults.list()]);
      hydrate(c, vs);
    });
  }, [hydrate]);

  useEffect(() => {
    if (me?.isAdmin) void load();
  }, [load, me?.isAdmin]);

  if (me && !me.isAdmin) {
    return (
      <Card className="border border-border">
        <EmptyBox
          icon={<ShieldAlert className="size-6" />}
          title={wt('ops.title')}
          description={wt('users.forbidden')}
        />
      </Card>
    );
  }

  const savePartial = async (payload: OpsConfigUpdate) => {
    if (saving) return;
    await runGuarded(async () => {
      setSaving(true);
      try {
        const updated = await ops.update(payload);
        hydrate(updated, vaultList);
        toast.success(wt('ops.saved'));
      } finally {
        setSaving(false);
      }
    });
  };

  const navItems: { id: OpsSection; label: string; icon: typeof HardDrive }[] = [
    { id: 'backups', label: wt('ops.navBackups'), icon: HardDrive },
    { id: 'storage', label: wt('ops.navStorage'), icon: Server },
    { id: 'alerts', label: wt('ops.navAlerts'), icon: AlertTriangle },
    { id: 'bot', label: wt('ops.navBot'), icon: Activity },
  ];

  const plainVaults = vaultList.filter((v) => !v.e2ee);

  return (
    <div>
      <PageHeader title={wt('ops.title')} subtitle={wt('ops.subtitle')} />

      <div className="mb-4 md:hidden">
        <Select
          value={activeSec}
          onChange={(k) => {
            if (k) navigate(`#/ops/${String(k)}`);
          }}
          fullWidth
        >
          <Label className="sr-only">{wt('ops.title')}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              {navItems.map((it) => (
                <ListBox.Item key={it.id} id={it.id} textValue={it.label}>
                  {it.label}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
      </div>

      {!cfg ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
          <nav aria-label={wt('ops.title')} className="hidden flex-col gap-1 md:flex">
            {navItems.map((it) => {
              const Icon = it.icon;
              return (
                <a
                  key={it.id}
                  href={`#/ops/${it.id}`}
                  className={`flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-colors ${
                    activeSec === it.id
                      ? 'bg-accent/12 text-accent font-medium'
                      : 'text-foreground/80 hover:bg-surface-secondary'
                  }`}
                >
                  <Icon className="size-4" />
                  <span>{it.label}</span>
                </a>
              );
            })}
          </nav>

          <div className="max-w-3xl">
            {activeSec === 'backups' ? (
              <Card className="border border-border">
                <Card.Header>
                  <Card.Title>{wt('ops.backupTitle')}</Card.Title>
                  <Card.Description>{wt('ops.backupDesc')}</Card.Description>
                </Card.Header>
                <Card.Content className="space-y-4">
                  <Switch isSelected={bkEnabled} onChange={setBkEnabled}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('ops.backupEnable')}</Label>
                    </Switch.Content>
                  </Switch>
                  <Separator />
                  <SettingsRow label={wt('ops.backupInterval')}>
                    <TextField value={bkInterval} onChange={setBkInterval} fullWidth>
                      <Label className="sr-only">{wt('ops.backupInterval')}</Label>
                      <Input type="number" min={1} max={720} fullWidth />
                    </TextField>
                  </SettingsRow>
                  <Separator />
                  <SettingsRow label={wt('ops.backupRetention')}>
                    <TextField value={bkRetention} onChange={setBkRetention} fullWidth>
                      <Label className="sr-only">{wt('ops.backupRetention')}</Label>
                      <Input type="number" min={1} max={90} fullWidth />
                    </TextField>
                  </SettingsRow>
                  <Separator />
                  <SettingsRow label={wt('ops.backupPass')}>
                    <SecretField
                      srOnlyLabel={wt('ops.backupPass')}
                      hasCurrent={cfg.backup.hasPassphrase}
                      state={bkPass}
                      onChange={setBkPass}
                    />
                  </SettingsRow>
                  <p className="text-muted text-xs">{bkStatusText}</p>
                  <Separator />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      variant="secondary"
                      onPress={() => {
                        void runGuarded(async () => {
                          setBkStatusText(wt('ops.runningBackup'));
                          const r = await ops.runBackup();
                          const msg = r.ok
                            ? `${r.file ?? ''} · ${fmtBytes(r.bytes)}${r.uploaded ? ' · S3 ✓' : ''}`
                            : `Error: ${r.error ?? 'failed'}`;
                          setBkStatusText(msg);
                          if (r.ok) toast.success(msg);
                          else toast.danger(msg);
                        });
                      }}
                    >
                      <RefreshCw className="size-4" />
                      {wt('ops.runBackup')}
                    </Button>
                    <Button
                      variant="primary"
                      isDisabled={saving}
                      onPress={() =>
                        void savePartial({
                          backup: {
                            enabled: bkEnabled,
                            intervalHours: Math.max(1, Number(bkInterval) || 24),
                            retentionCount: Math.max(1, Number(bkRetention) || 7),
                            passphrase: readSecret(bkPass),
                          },
                        })
                      }
                    >
                      <Check className="size-4" />
                      {wt('ops.saveBtn')}
                    </Button>
                  </div>
                </Card.Content>
              </Card>
            ) : null}

            {activeSec === 'storage' ? (
              <Card className="border border-border">
                <Card.Header>
                  <Card.Title>{wt('ops.s3Title')}</Card.Title>
                  <Card.Description>{wt('ops.s3Desc')}</Card.Description>
                </Card.Header>
                <Card.Content className="space-y-4">
                  <Switch isSelected={s3Enabled} onChange={setS3Enabled}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('ops.s3Enable')}</Label>
                    </Switch.Content>
                  </Switch>
                  <Separator />
                  <TextField value={s3Endpoint} onChange={setS3Endpoint} fullWidth>
                    <Label>{wt('ops.s3Endpoint')}</Label>
                    <Input fullWidth placeholder={wt('ops.s3EndpointPh')} />
                  </TextField>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <TextField value={s3Region} onChange={setS3Region} fullWidth>
                      <Label>{wt('ops.s3Region')}</Label>
                      <Input fullWidth />
                    </TextField>
                    <TextField value={s3Bucket} onChange={setS3Bucket} fullWidth>
                      <Label>{wt('ops.s3Bucket')}</Label>
                      <Input fullWidth />
                    </TextField>
                    <TextField value={s3Prefix} onChange={setS3Prefix} fullWidth>
                      <Label>{wt('ops.s3Prefix')}</Label>
                      <Input fullWidth />
                    </TextField>
                    <TextField value={s3Access} onChange={setS3Access} fullWidth>
                      <Label>{wt('ops.s3AccessKey')}</Label>
                      <Input fullWidth />
                    </TextField>
                  </div>
                  <SecretField
                    label={wt('ops.s3SecretKey')}
                    hasCurrent={cfg.s3.hasSecretKey}
                    state={s3Secret}
                    onChange={setS3Secret}
                  />
                  <Separator />
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      isDisabled={saving}
                      onPress={() =>
                        void savePartial({
                          s3: {
                            enabled: s3Enabled,
                            endpoint: s3Endpoint.trim(),
                            region: s3Region.trim() || 'auto',
                            bucket: s3Bucket.trim(),
                            prefix: s3Prefix.trim(),
                            accessKey: s3Access.trim(),
                            secretKey: readSecret(s3Secret),
                          },
                        })
                      }
                    >
                      <Check className="size-4" />
                      {wt('ops.saveBtn')}
                    </Button>
                  </div>
                </Card.Content>
              </Card>
            ) : null}

            {activeSec === 'alerts' ? (
              <Card className="border border-border">
                <Card.Header>
                  <Card.Title>{wt('ops.alertsTitle')}</Card.Title>
                  <Card.Description>{wt('ops.alertsDesc')}</Card.Description>
                </Card.Header>
                <Card.Content className="space-y-4">
                  <Switch isSelected={alEnabled} onChange={setAlEnabled}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('ops.alertsEnable')}</Label>
                    </Switch.Content>
                  </Switch>
                  <Separator />
                  <SecretField
                    label={wt('ops.alertsTgToken')}
                    hasCurrent={cfg.alerts.hasTelegramBotToken}
                    state={alTgTok}
                    onChange={setAlTgTok}
                  />
                  <TextField value={alTgChat} onChange={setAlTgChat} fullWidth>
                    <Label>{wt('ops.alertsTgChat')}</Label>
                    <Input fullWidth />
                  </TextField>
                  <TextField value={alWebhook} onChange={setAlWebhook} fullWidth>
                    <Label>{wt('ops.alertsWebhook')}</Label>
                    <Input fullWidth placeholder="https://…" />
                  </TextField>
                  {alResultText ? <p className="text-muted text-xs">{alResultText}</p> : null}
                  <Separator />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      variant="secondary"
                      onPress={() => {
                        void runGuarded(async () => {
                          const r = await ops.testAlert();
                          const text = r.results.length
                            ? r.results
                                .map((x) => `${x.channel}: ${x.ok ? 'OK' : x.error}`)
                                .join(' · ')
                            : 'no channels enabled';
                          setAlResultText(text);
                          if (r.ok) toast.success(text);
                          else toast.danger(text);
                        });
                      }}
                    >
                      {wt('ops.testAlert')}
                    </Button>
                    <Button
                      variant="primary"
                      isDisabled={saving}
                      onPress={() =>
                        void savePartial({
                          alerts: {
                            enabled: alEnabled,
                            telegramBotToken: readSecret(alTgTok),
                            telegramChatId: alTgChat.trim(),
                            webhookUrl: alWebhook.trim(),
                          },
                        })
                      }
                    >
                      <Check className="size-4" />
                      {wt('ops.saveBtn')}
                    </Button>
                  </div>
                </Card.Content>
              </Card>
            ) : null}

            {activeSec === 'bot' ? (
              <Card className="border border-border">
                <Card.Header>
                  <Card.Title>{wt('ops.tgBotTitle')}</Card.Title>
                  <Card.Description>{wt('ops.tgBotDesc')}</Card.Description>
                </Card.Header>
                <Card.Content className="space-y-4">
                  <Switch isSelected={tbEnabled} onChange={setTbEnabled}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('ops.tgBotEnable')}</Label>
                    </Switch.Content>
                  </Switch>
                  <Separator />
                  <SecretField
                    label={wt('ops.tgBotToken')}
                    hasCurrent={cfg.telegramBot.hasBotToken}
                    state={tbTok}
                    onChange={setTbTok}
                  />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Select
                      value={tbVaultId}
                      onChange={(k) => setTbVaultId(k ? String(k) : '')}
                      fullWidth
                    >
                      <Label>{wt('ops.tgBotVault')}</Label>
                      <Select.Trigger>
                        <Select.Value />
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          <ListBox.Item id="" textValue={wt('ops.tgBotVaultNone')}>
                            {wt('ops.tgBotVaultNone')}
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                          {plainVaults.map((v) => (
                            <ListBox.Item key={v.id} id={v.id} textValue={v.name}>
                              {v.name}
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          ))}
                          {cfg.telegramBot.vaultId &&
                          !plainVaults.some((v) => v.id === cfg.telegramBot.vaultId) ? (
                            <ListBox.Item
                              id={cfg.telegramBot.vaultId}
                              textValue={cfg.telegramBot.vaultId}
                            >
                              {cfg.telegramBot.vaultId}
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          ) : null}
                        </ListBox>
                      </Select.Popover>
                    </Select>

                    <TextField value={tbInbox} onChange={setTbInbox} fullWidth>
                      <Label>{wt('ops.tgBotInbox')}</Label>
                      <Input fullWidth />
                    </TextField>
                  </div>

                  <TextField value={tbChats} onChange={setTbChats} fullWidth>
                    <Label>{wt('ops.tgBotChats')}</Label>
                    <TextArea rows={3} fullWidth />
                  </TextField>
                  <p className="text-muted text-xs">{wt('ops.tgBotNote')}</p>

                  {cfg.telegramBot.lastError ? (
                    <Chip color="danger" variant="soft">
                      {cfg.telegramBot.lastError}
                    </Chip>
                  ) : null}

                  <Separator />
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      isDisabled={saving}
                      onPress={() =>
                        void savePartial({
                          telegramBot: {
                            enabled: tbEnabled,
                            botToken: readSecret(tbTok),
                            vaultId: tbVaultId || null,
                            inboxDir: tbInbox.trim() || 'Inbox',
                            allowedChatIds: tbChats
                              .split(/[\s,]+/)
                              .map((s) => s.trim())
                              .filter(Boolean),
                          },
                        })
                      }
                    >
                      <Check className="size-4" />
                      {wt('ops.saveBtn')}
                    </Button>
                  </div>
                </Card.Content>
              </Card>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
