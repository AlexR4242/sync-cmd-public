import {
  Button,
  Card,
  Label,
  ListBox,
  Select,
  Separator,
  toast,
} from '@heroui/react';
import { Check, KeyRound, LogOut, Sliders } from 'lucide-react';
import { useState } from 'react';
import { api, auth, clearCiphers, session } from '../api.js';
import { PageHeader } from '../components/PageHeader.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { SettingsRow } from '../components/SettingsRow.js';
import { wt, type WebLocale } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';
import type { ThemePref } from '../theme.js';

export type AccountSection = 'security' | 'preferences';

export function AccountPage({ section = 'security' }: { section?: AccountSection }) {
  const { me, navigate, confirm, locale, setAppLocale, theme, setAppTheme } = useApp();
  const activeSec: AccountSection = section === 'preferences' ? 'preferences' : 'security';

  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [touchedCur, setTouchedCur] = useState(false);
  const [touchedNew, setTouchedNew] = useState(false);
  const [touchedNew2, setTouchedNew2] = useState(false);
  const [saving, setSaving] = useState(false);

  if (!me) return null;

  const curErr = touchedCur && !curPw ? wt('vaults.errCurPwd') : null;
  const newErr = touchedNew && newPw.length < 8 ? wt('vaults.errShortPwd') : null;
  const new2Err = touchedNew2 && newPw2 !== newPw ? wt('vaults.errMismatchPwd') : null;

  const handleSavePwd = async () => {
    setTouchedCur(true);
    setTouchedNew(true);
    setTouchedNew2(true);
    if (saving || !curPw || newPw.length < 8 || newPw2 !== newPw) return;
    await runGuarded(async () => {
      setSaving(true);
      try {
        await api('POST', '/v1/auth/password', { login: me.login, current: curPw, next: newPw });
        const r = await api<{ sessionToken: string }>('POST', '/v1/auth/login', {
          login: me.login,
          password: newPw,
        });
        session.token = r.sessionToken;
        setCurPw('');
        setNewPw('');
        setNewPw2('');
        setTouchedCur(false);
        setTouchedNew(false);
        setTouchedNew2(false);
        toast.success(wt('vaults.pwdChanged'));
      } finally {
        setSaving(false);
      }
    });
  };

  const handleLogoutAll = async () => {
    if (
      !(await confirm({
        title: wt('vaults.logoutAll'),
        body: wt('vaults.logoutAllConfirm'),
        confirmLabel: wt('vaults.logoutAll'),
        danger: true,
      }))
    )
      return;
    await runGuarded(async () => {
      await auth.logoutAll();
      session.token = null;
      clearCiphers();
      navigate('#/login');
    });
  };

  return (
    <div>
      <PageHeader
        title={wt('account.title')}
        subtitle={wt('account.subtitle', { login: me.login })}
      />

      {/* Mobile section selector */}
      <div className="mb-4 md:hidden">
        <Select
          value={activeSec}
          onChange={(k) => {
            if (k) navigate(`#/account/${String(k)}`);
          }}
          fullWidth
        >
          <Label className="sr-only">{wt('account.title')}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              <ListBox.Item id="security" textValue={wt('account.security')}>
                {wt('account.security')}
                <ListBox.ItemIndicator />
              </ListBox.Item>
              <ListBox.Item id="preferences" textValue={wt('account.preferences')}>
                {wt('account.preferences')}
                <ListBox.ItemIndicator />
              </ListBox.Item>
            </ListBox>
          </Select.Popover>
        </Select>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-[210px_minmax(0,1fr)]">
        <nav aria-label={wt('account.title')} className="hidden flex-col gap-1 md:flex">
          <a
            href="#/account/security"
            className={`flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-colors ${
              activeSec === 'security'
                ? 'bg-accent/12 text-accent font-medium'
                : 'text-foreground/80 hover:bg-surface-secondary'
            }`}
          >
            <KeyRound className="size-4" />
            <span>{wt('account.security')}</span>
          </a>
          <a
            href="#/account/preferences"
            className={`flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-colors ${
              activeSec === 'preferences'
                ? 'bg-accent/12 text-accent font-medium'
                : 'text-foreground/80 hover:bg-surface-secondary'
            }`}
          >
            <Sliders className="size-4" />
            <span>{wt('account.preferences')}</span>
          </a>
        </nav>

        <div className="max-w-3xl space-y-6">
          {activeSec === 'preferences' ? (
            <Card className="border border-border">
              <Card.Header>
                <Card.Title>{wt('account.preferences')}</Card.Title>
                <Card.Description>{wt('account.preferencesDesc')}</Card.Description>
              </Card.Header>
              <Card.Content className="pt-0">
                <Separator />
                <SettingsRow label={wt('account.themeLabel')}>
                  <Select
                    value={theme}
                    onChange={(k) => {
                      if (k) setAppTheme(String(k) as ThemePref);
                    }}
                    fullWidth
                  >
                    <Label className="sr-only">{wt('account.themeLabel')}</Label>
                    <Select.Trigger>
                      <Select.Value />
                      <Select.Indicator />
                    </Select.Trigger>
                    <Select.Popover>
                      <ListBox>
                        <ListBox.Item id="auto" textValue={wt('theme.auto')}>
                          {wt('theme.auto')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                        <ListBox.Item id="light" textValue={wt('theme.light')}>
                          {wt('theme.light')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                        <ListBox.Item id="dark" textValue={wt('theme.dark')}>
                          {wt('theme.dark')}
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      </ListBox>
                    </Select.Popover>
                  </Select>
                </SettingsRow>
                <Separator />
                <SettingsRow label={wt('account.langLabel')}>
                  <Select
                    value={locale}
                    onChange={(k) => {
                      if (k) setAppLocale(String(k) as WebLocale);
                    }}
                    fullWidth
                  >
                    <Label className="sr-only">{wt('account.langLabel')}</Label>
                    <Select.Trigger>
                      <Select.Value />
                      <Select.Indicator />
                    </Select.Trigger>
                    <Select.Popover>
                      <ListBox>
                        <ListBox.Item id="ru" textValue="Русский">
                          Русский
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                        <ListBox.Item id="en" textValue="English">
                          English
                          <ListBox.ItemIndicator />
                        </ListBox.Item>
                      </ListBox>
                    </Select.Popover>
                  </Select>
                </SettingsRow>
              </Card.Content>
            </Card>
          ) : (
            <>
              <Card className="border border-border">
                <Card.Header>
                  <Card.Title>{wt('vaults.passwordTitle')}</Card.Title>
                  <Card.Description>{wt('vaults.passwordDesc')}</Card.Description>
                </Card.Header>
                <Card.Content className="space-y-4">
                  <PasswordInput
                    label={wt('vaults.curPwdLabel')}
                    value={curPw}
                    onChange={setCurPw}
                    onBlur={() => setTouchedCur(true)}
                    placeholder={wt('vaults.curPwdPh')}
                    autoComplete="current-password"
                    error={curErr}
                    isRequired
                  />
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <PasswordInput
                      label={wt('vaults.newPwdLabel')}
                      value={newPw}
                      onChange={setNewPw}
                      onBlur={() => setTouchedNew(true)}
                      placeholder={wt('vaults.newPwdPh')}
                      autoComplete="new-password"
                      description={wt('vaults.newPwdHint')}
                      error={newErr}
                      isRequired
                    />
                    <PasswordInput
                      label={wt('vaults.newPwd2Label')}
                      value={newPw2}
                      onChange={setNewPw2}
                      onBlur={() => setTouchedNew2(true)}
                      placeholder={wt('vaults.phrase2Ph')}
                      autoComplete="new-password"
                      error={new2Err}
                      isRequired
                    />
                  </div>
                  <Separator />
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-muted text-xs">{wt('vaults.pwdResetHint')}</span>
                    <Button
                      variant="primary"
                      isDisabled={saving}
                      onPress={() => void handleSavePwd()}
                    >
                      <Check className="size-4" />
                      {wt('vaults.changePwd')}
                    </Button>
                  </div>
                </Card.Content>
              </Card>

              <Card className="border-danger/40 border">
                <Card.Header>
                  <Card.Title className="text-danger">{wt('account.dangerTitle')}</Card.Title>
                  <Card.Description>{wt('account.dangerDesc')}</Card.Description>
                </Card.Header>
                <Card.Content>
                  <Button variant="danger" onPress={() => void handleLogoutAll()}>
                    <LogOut className="size-4" />
                    {wt('vaults.logoutAll')}
                  </Button>
                </Card.Content>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
