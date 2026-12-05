import { GUIDE_INSTALL_URL } from '@sync-cmd/protocol';
import { Button, Card, FieldError, Input, Label, Spinner, TextField } from '@heroui/react';
import { ExternalLink, ServerOff } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, session } from '../api.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';
import { isUnconfigured } from '../setupApi.js';

export function NotConfiguredView() {
  return (
    <Card className="mx-auto w-full max-w-md border border-border shadow-sm">
      <Card.Header className="flex flex-row items-center gap-3 pb-2">
        <div className="bg-surface-secondary text-muted flex size-10 items-center justify-center rounded-xl border border-border">
          <ServerOff className="size-5" />
        </div>
        <Card.Title className="text-lg font-semibold">Сервер ещё не настроен</Card.Title>
      </Card.Header>
      <Card.Content className="space-y-3 pt-1">
        <p className="text-muted text-sm leading-relaxed">
          Настройка идёт в терминале или по ссылке, которую показал мастер установки. Потеряли её —
          запустите установку ещё раз той же командой: мастер продолжит с того же места.
        </p>
        <a
          href={GUIDE_INSTALL_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent inline-flex items-center gap-1.5 text-sm font-medium hover:underline"
        >
          <span>Инструкция по установке</span>
          <ExternalLink className="size-3.5" />
        </a>
      </Card.Content>
    </Card>
  );
}

export function LoginPage() {
  const { navigate } = useApp();
  const [login, setLogin] = useState('admin');
  const [password, setPassword] = useState('');
  const [touchedLogin, setTouchedLogin] = useState(false);
  const [touchedPw, setTouchedPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unconfigured, setUnconfigured] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    void isUnconfigured()
      .then((res) => {
        if (alive) setUnconfigured(res);
      })
      .catch(() => {
        if (alive) setUnconfigured(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (unconfigured === null) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (unconfigured) {
    return <NotConfiguredView />;
  }

  const loginErr = touchedLogin && !login.trim() ? wt('login.errUser') : null;
  const pwErr = touchedPw && !password ? wt('login.errPass') : null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTouchedLogin(true);
    setTouchedPw(true);
    if (!login.trim() || !password || busy) return;
    await runGuarded(async () => {
      setBusy(true);
      try {
        const r = await api<{ sessionToken: string }>('POST', '/v1/auth/login', {
          login,
          password,
        });
        session.token = r.sessionToken;
        navigate('#/vaults');
      } finally {
        setBusy(false);
      }
    });
  };

  return (
    <Card className="mx-auto w-full max-w-md border border-border shadow-sm">
      <Card.Header className="flex flex-row items-center gap-3 pb-2">
        <img src="/icon.svg" alt="" width={38} height={38} className="shrink-0 rounded-lg" />
        <div className="min-w-0">
          <Card.Title className="text-xl font-semibold">{wt('login.title')}</Card.Title>
          <Card.Description className="text-xs leading-relaxed">
            {wt('login.subtitle')}
          </Card.Description>
        </div>
      </Card.Header>
      <Card.Content>
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4 pt-2">
          <TextField
            value={login}
            onChange={(v) => setLogin(v)}
            isInvalid={Boolean(loginErr)}
            isRequired
            fullWidth
          >
            <Label>{wt('login.userLabel')}</Label>
            <Input
              fullWidth
              placeholder={wt('login.userPh')}
              autoComplete="username"
              spellCheck={false}
              onBlur={() => setTouchedLogin(true)}
            />
            {loginErr ? <FieldError>{loginErr}</FieldError> : null}
          </TextField>

          <PasswordInput
            label={wt('login.passLabel')}
            value={password}
            onChange={setPassword}
            onBlur={() => setTouchedPw(true)}
            placeholder={wt('login.passPh')}
            autoComplete="current-password"
            error={pwErr}
            isRequired
            autoFocus
          />

          <Button type="submit" variant="primary" fullWidth isDisabled={busy} className="mt-1">
            {busy ? <Spinner size="sm" color="current" /> : null}
            {wt('login.submit')}
          </Button>
        </form>
      </Card.Content>
    </Card>
  );
}
