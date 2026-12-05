import {
  GUIDE_INSTALL_URL,
  PASSWORD_MIN,
  certAdvice,
  dnsAdvice,
  recordName,
  type DnsCheck,
  type SetupDomainRes,
  type SetupStatus,
} from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Checkbox,
  Chip,
  Input,
  Label,
  Radio,
  RadioGroup,
  Spinner,
  TextField,
} from '@heroui/react';
import { Check, CheckCircle2, Clock, RefreshCw, XCircle } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, session } from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { useApp } from '../lib/appContext.js';
import { generatePassword } from '../password.js';
import { setupApi, setupToken } from '../setupApi.js';

const DNS_RECHECK_MS = 15_000;
const RESTART_WAIT_MS = 60_000;
const PASSWORD_MAX = 200;
const GEN_PASSWORD_KEY = 'sync-cmd.setup.gen';

function errMessage(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'неизвестная ошибка';
}

function loadGeneratedPassword(): string {
  const cached = sessionStorage.getItem(GEN_PASSWORD_KEY);
  if (cached) return cached;
  const fresh = generatePassword();
  sessionStorage.setItem(GEN_PASSWORD_KEY, fresh);
  return fresh;
}

function RecordBlock({ domain, ip }: { domain: string; ip: string }) {
  const name = recordName(domain);
  return (
    <div className="bg-surface-secondary border-border mt-2 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2 rounded-xl border p-3 text-xs">
      <span className="text-muted">Тип</span>
      <code className="font-mono font-semibold">A</code>
      <span />
      <span className="text-muted">Имя</span>
      <code className="font-mono break-all">{name}</code>
      <CopyButton text={name} />
      <span className="text-muted">Значение</span>
      <code className="font-mono break-all">{ip}</code>
      <CopyButton text={ip} />
    </div>
  );
}

function CheckLine({ c, publicIp }: { c: DnsCheck; publicIp: string | null }) {
  if (c.ok) {
    return (
      <div className="text-success flex items-center gap-2 text-sm font-medium">
        <CheckCircle2 className="size-4 shrink-0" />
        <span>{`${c.domain} → ${c.a.join(', ')}`}</span>
      </div>
    );
  }
  const [first, ...rest] = dnsAdvice(c, publicIp);
  const needsRecord =
    publicIp !== null &&
    (c.problem === 'not-found' || c.problem === 'wrong-ip' || c.problem === 'extra-ip');
  return (
    <div className="border-danger/30 bg-danger/5 space-y-1.5 rounded-xl border p-3">
      <div className="text-danger flex items-center gap-2 text-sm font-medium">
        <XCircle className="size-4 shrink-0" />
        <span>{first ?? c.domain}</span>
      </div>
      <div className="text-muted space-y-1 pl-6 text-xs">
        {rest.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
        {needsRecord && publicIp ? <RecordBlock domain={c.domain} ip={publicIp} /> : null}
      </div>
    </div>
  );
}

export function SetupPage() {
  const { navigate, confirm } = useApp();
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [invalidToken, setInvalidToken] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  // Step 1 state
  const [domain, setDomain] = useState('');
  const [withPublish, setWithPublish] = useState(false);
  const [publishDomain, setPublishDomain] = useState('');
  const [domainBusy, setDomainBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [domainRes, setDomainRes] = useState<SetupDomainRes | null>(null);
  const [domainErr, setDomainErr] = useState<string | null>(null);
  const [willAutoRecheck, setWillAutoRecheck] = useState(false);
  const recheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Step 2 state
  const [certBusy, setCertBusy] = useState(false);
  const [certErr, setCertErr] = useState<string | null>(null);
  const [certOk, setCertOk] = useState(false);
  const [certChecks, setCertChecks] = useState<Awaited<ReturnType<typeof setupApi.certificate>>['checks']>([]);

  // Step 3 state
  const [pwMode, setPwMode] = useState<'own' | 'gen'>('own');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [generatedPw] = useState<string>(() => loadGeneratedPassword());
  const [genSaved, setGenSaved] = useState(false);
  const [pwErr, setPwErr] = useState<string | null>(null);
  const [pwBusy, setPwBusy] = useState(false);

  const stopRecheck = useCallback(() => {
    if (recheckTimerRef.current) {
      clearTimeout(recheckTimerRef.current);
      recheckTimerRef.current = null;
    }
    setWillAutoRecheck(false);
  }, []);

  useEffect(() => () => stopRecheck(), [stopRecheck]);

  const loadStatus = useCallback(async () => {
    stopRecheck();
    setLoadErr(null);
    try {
      const st = await setupApi.status();
      if (!('stage' in st)) {
        setupToken.value = null;
        setInvalidToken(true);
        return;
      }
      setStatus(st);
      setDomain(st.domain ?? '');
      setWithPublish(Boolean(st.publishDomain));
      setPublishDomain(st.publishDomain ?? '');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setupToken.value = null;
        sessionStorage.removeItem(GEN_PASSWORD_KEY);
        navigate('#/login');
        return;
      }
      setLoadErr(errMessage(e));
    }
  }, [navigate, stopRecheck]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const waitRestart = useCallback(async () => {
    setRestarting(true);
    const until = Date.now() + RESTART_WAIT_MS;
    await new Promise((r) => setTimeout(r, 2000));
    while (Date.now() < until) {
      try {
        const st = await setupApi.status();
        if ('stage' in st && !st.restartPending) {
          setRestarting(false);
          return;
        }
      } catch {
        // server restarting
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    setRestarting(false);
    throw new Error('Сервер не вернулся за минуту. На сервере выполните: sync-cmd status');
  }, []);

  const submitDomain = useCallback(
    async (force = false) => {
      if (domainBusy) return;
      stopRecheck();
      setDomainBusy(true);
      setDomainErr(null);
      try {
        const res = await setupApi.domain({
          domain,
          publishDomain: withPublish ? publishDomain : null,
          force,
        });
        if (res.saved) {
          if (res.restart) await waitRestart();
          await loadStatus();
          return;
        }
        setDomainRes(res);
        const badSyntax = res.checks.some((c) => c.problem === 'invalid' || c.problem === 'same');
        if (!badSyntax) {
          setWillAutoRecheck(true);
          recheckTimerRef.current = setTimeout(() => void submitDomain(false), DNS_RECHECK_MS);
        }
      } catch (e) {
        setDomainErr(errMessage(e));
        setWillAutoRecheck(true);
        recheckTimerRef.current = setTimeout(() => void submitDomain(false), DNS_RECHECK_MS);
      } finally {
        setDomainBusy(false);
      }
    },
    [domain, domainBusy, loadStatus, publishDomain, stopRecheck, waitRestart, withPublish],
  );

  const runCertificate = useCallback(async () => {
    if (!status || status.stage !== 'certificate') return;
    setCertBusy(true);
    setCertErr(null);
    setCertChecks([]);
    try {
      const res = await setupApi.certificate();
      if (res.ok) {
        setCertOk(true);
        const target = `https://${status.domain}/?setup=${encodeURIComponent(setupToken.value ?? '')}`;
        setTimeout(() => {
          location.href = target;
        }, 1500);
      } else {
        setCertChecks(res.checks);
      }
    } catch (e) {
      setCertErr(errMessage(e));
    } finally {
      setCertBusy(false);
    }
  }, [status]);

  useEffect(() => {
    if (status?.stage === 'certificate') {
      void runCertificate();
    }
  }, [status?.stage, runCertificate]);

  const finishPassword = async () => {
    if (pwBusy) return;
    setPwErr(null);
    let password: string;
    if (pwMode === 'own') {
      if (p1.length < PASSWORD_MIN) {
        setPwErr(`Пароль не короче ${PASSWORD_MIN} символов`);
        return;
      }
      if (p1.length > PASSWORD_MAX) {
        setPwErr(`Пароль не длиннее ${PASSWORD_MAX} символов`);
        return;
      }
      if (p1 !== p2) {
        setPwErr('Пароли не совпадают');
        return;
      }
      password = p1;
    } else {
      if (!genSaved) {
        setPwErr('Сначала сохраните пароль и отметьте галочку — второй раз он не покажется');
        return;
      }
      password = generatedPw;
    }

    setPwBusy(true);
    try {
      const r = await setupApi.password(password);
      session.token = r.sessionToken;
      setupToken.value = null;
      sessionStorage.removeItem(GEN_PASSWORD_KEY);
      navigate('#/vaults');
    } catch (e) {
      setPwErr(errMessage(e));
    } finally {
      setPwBusy(false);
    }
  };

  if (invalidToken) {
    return (
      <Card className="mx-auto w-full max-w-lg border border-border">
        <Card.Header>
          <Card.Title>Ссылка мастера не подошла</Card.Title>
        </Card.Header>
        <Card.Content className="space-y-3">
          <p className="text-muted text-sm leading-relaxed">
            Откройте ссылку, которую показал мастер установки в терминале. Потеряли её — запустите
            установку ещё раз той же командой: мастер продолжит с того же места и покажет ссылку
            снова.
          </p>
          <a href={GUIDE_INSTALL_URL} target="_blank" rel="noopener noreferrer" className="text-accent text-sm hover:underline">
            Инструкция по установке
          </a>
        </Card.Content>
      </Card>
    );
  }

  if (loadErr) {
    return (
      <Card className="mx-auto w-full max-w-lg border border-border">
        <Card.Content className="space-y-3 p-5">
          <p className="text-danger text-sm">{loadErr}</p>
          <Button size="sm" onPress={() => void loadStatus()}>
            Повторить
          </Button>
        </Card.Content>
      </Card>
    );
  }

  if (!status) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  const order: [SetupStatus['stage'], string][] = [
    ['domain', '1. Адрес'],
    ['certificate', '2. Сертификат'],
    ['password', '3. Пароль'],
  ];
  const stepIndex = order.findIndex(([s]) => s === status.stage);

  return (
    <div className="mx-auto w-full max-w-xl space-y-4">
      <div className="space-y-2">
        <h1 className="text-foreground text-xl font-semibold">Настройка Sync.CMD</h1>
        <div className="flex flex-wrap gap-2">
          {order.map(([stageKey, label], i) => (
            <Chip
              key={stageKey}
              size="sm"
              color={i < stepIndex ? 'success' : i === stepIndex ? 'accent' : 'default'}
              variant={i <= stepIndex ? 'soft' : 'secondary'}
              className="gap-1"
            >
              {i < stepIndex ? <Check className="size-3" /> : null}
              {label}
            </Chip>
          ))}
        </div>
      </div>

      {status.stage === 'domain' ? (
        <Card className="border border-border">
          <Card.Header>
            <Card.Title>Адрес сервера</Card.Title>
            <Card.Description>
              {`Домен, по которому к серверу будут подключаться устройства, например sync.example.ru.${status.publicIp ? ` IP этого сервера: ${status.publicIp}.` : ''}`}
            </Card.Description>
          </Card.Header>
          <Card.Content className="space-y-4">
            <TextField
              value={domain}
              onChange={(v) => {
                stopRecheck();
                setDomain(v);
              }}
              fullWidth
            >
              <Label>Основной домен</Label>
              <Input
                fullWidth
                placeholder="sync.example.ru"
                autoComplete="off"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submitDomain(false);
                }}
              />
            </TextField>

            <Checkbox
              isSelected={withPublish}
              onChange={(sel) => {
                stopRecheck();
                setWithPublish(sel);
              }}
            >
              <Checkbox.Content>
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                Публикация заметок по ссылке — нужен второй адрес, например pub.example.ru
              </Checkbox.Content>
            </Checkbox>

            {withPublish ? (
              <TextField
                value={publishDomain}
                onChange={(v) => {
                  stopRecheck();
                  setPublishDomain(v);
                }}
                fullWidth
              >
                <Label>Домен публикаций</Label>
                <Input
                  fullWidth
                  placeholder="pub.example.ru"
                  autoComplete="off"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void submitDomain(false);
                  }}
                />
              </TextField>
            ) : null}

            <Button
              variant="primary"
              isDisabled={domainBusy || restarting}
              onPress={() => void submitDomain(false)}
            >
              {domainBusy || restarting ? <Spinner size="sm" color="current" /> : null}
              Проверить и сохранить
            </Button>

            {restarting ? (
              <div className="text-muted flex items-center gap-2 text-sm">
                <Clock className="size-4" />
                <span>Перезапускаю сервер, чтобы включить публикацию…</span>
              </div>
            ) : null}

            {domainErr ? (
              <div className="border-danger/30 bg-danger/5 space-y-2 rounded-xl border p-3">
                <div className="text-danger text-sm">{`Не удалось проверить: ${domainErr}`}</div>
                {willAutoRecheck ? (
                  <p className="text-muted text-xs">
                    Попробую снова через 15 секунд — страницу можно не трогать.
                  </p>
                ) : null}
                <Button size="sm" variant="secondary" onPress={() => void submitDomain(false)}>
                  Проверить сейчас
                </Button>
              </div>
            ) : null}

            {domainRes ? (
              <div className="space-y-3">
                {domainRes.checks.map((c, idx) => (
                  <CheckLine key={idx} c={c} publicIp={status.publicIp} />
                ))}
                {!domainRes.checks.some((c) => c.problem === 'invalid' || c.problem === 'same') ? (
                  <div className="space-y-2 pt-1">
                    {willAutoRecheck ? (
                      <p className="text-muted flex items-center gap-1.5 text-xs">
                        <Clock className="size-3.5" />
                        <span>Проверяю снова каждые 15 секунд — страницу можно не трогать.</span>
                      </p>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="secondary" onPress={() => void submitDomain(false)}>
                        Проверить сейчас
                      </Button>
                      {domainRes.checks.some(
                        (c) => c.problem === 'wrong-ip' || c.problem === 'extra-ip',
                      ) ? (
                        <Button
                          size="sm"
                          variant="danger-soft"
                          onPress={() => {
                            void (async () => {
                              if (
                                await confirm({
                                  title: 'Продолжить с текущим DNS?',
                                  body: 'Запись указывает не на этот сервер. Так стоит делать, только если IP сервера определился неверно (например, NAT у провайдера).',
                                  confirmLabel: 'Всё равно продолжить',
                                  danger: true,
                                })
                              ) {
                                void submitDomain(true);
                              }
                            })();
                          }}
                        >
                          Всё равно продолжить
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </Card.Content>
        </Card>
      ) : null}

      {status.stage === 'certificate' ? (
        <Card className="border border-border">
          <Card.Header>
            <Card.Title>Сертификат</Card.Title>
          </Card.Header>
          <Card.Content className="space-y-4">
            {certBusy ? (
              <div className="flex items-center gap-3 text-sm">
                <Spinner size="sm" />
                <span>
                  {`Получаю сертификат Let's Encrypt для ${[status.domain, status.publishDomain].filter(Boolean).join(' и ')}. Обычно это 10–30 секунд, иногда до полутора минут.`}
                </span>
              </div>
            ) : null}

            {certOk && status.domain ? (
              <div className="space-y-2">
                <div className="text-success flex items-center gap-2 text-sm font-medium">
                  <CheckCircle2 className="size-4" />
                  <span>Сертификат получен.</span>
                </div>
                <p className="text-muted text-sm">
                  Перехожу на защищённый адрес — там задаётся пароль. Если переход не случился:{' '}
                  <a
                    href={`https://${status.domain}/?setup=${encodeURIComponent(setupToken.value ?? '')}`}
                    className="text-accent underline"
                  >
                    {`https://${status.domain}/`}
                  </a>
                </p>
              </div>
            ) : null}

            {certErr ? <p className="text-danger text-sm">{`✗ Не удалось проверить сертификат: ${certErr}`}</p> : null}

            {certChecks.map((c, idx) => {
              if (c.ok) {
                return (
                  <div key={idx} className="text-success text-sm">
                    {`✓ ${c.domain}`}
                  </div>
                );
              }
              const [first, ...rest] = certAdvice(c);
              return (
                <div key={idx} className="border-danger/30 bg-danger/5 space-y-1 rounded-xl border p-3">
                  <div className="text-danger text-sm font-medium">{`✗ ${first ?? c.domain}`}</div>
                  {rest.map((l, i) => (
                    <div key={i} className="text-muted text-xs">
                      {l}
                    </div>
                  ))}
                </div>
              );
            })}

            {!certBusy && !certOk ? (
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" onPress={() => void runCertificate()}>
                  <RefreshCw className="size-4" />
                  Попробовать ещё раз
                </Button>
                <Button
                  variant="secondary"
                  onPress={() => setStatus({ ...status, stage: 'domain' })}
                >
                  Изменить адрес
                </Button>
              </div>
            ) : null}
          </Card.Content>
        </Card>
      ) : null}

      {status.stage === 'password' ? (
        <Card className="border border-border">
          <Card.Header>
            <Card.Title>Пароль панели</Card.Title>
            <Card.Description>
              Логин — admin. Пароль нужен только для входа в панель; устройства подключаются по
              одноразовым кодам.
            </Card.Description>
          </Card.Header>
          <Card.Content className="space-y-4">
            <RadioGroup
              value={pwMode}
              onChange={(val) => setPwMode(val as 'own' | 'gen')}
              aria-label="Способ задания пароля"
            >
              <Radio value="own">
                <Radio.Control>
                  <Radio.Indicator />
                </Radio.Control>
                <Radio.Content>Придумать самому</Radio.Content>
              </Radio>
              <Radio value="gen">
                <Radio.Control>
                  <Radio.Indicator />
                </Radio.Control>
                <Radio.Content>Сгенерировать</Radio.Content>
              </Radio>
            </RadioGroup>

            {pwMode === 'own' ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <PasswordInput
                  label="Пароль"
                  value={p1}
                  onChange={setP1}
                  placeholder={`от ${PASSWORD_MIN} символов`}
                  autoComplete="new-password"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void finishPassword();
                  }}
                />
                <PasswordInput
                  label="Ещё раз"
                  value={p2}
                  onChange={setP2}
                  placeholder="повторите пароль"
                  autoComplete="new-password"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void finishPassword();
                  }}
                />
              </div>
            ) : (
              <div className="bg-surface-secondary border-border space-y-3 rounded-xl border p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <code className="font-mono text-sm font-semibold break-all">{generatedPw}</code>
                  <CopyButton text={generatedPw} />
                </div>
                <Checkbox isSelected={genSaved} onChange={setGenSaved}>
                  <Checkbox.Content>
                    <Checkbox.Control>
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                    Пароль сохранён — в менеджере паролей или записан
                  </Checkbox.Content>
                </Checkbox>
              </div>
            )}

            {pwErr ? <p className="text-danger text-sm">{pwErr}</p> : null}

            <Button
              variant="primary"
              isDisabled={pwBusy}
              onPress={() => void finishPassword()}
            >
              {pwBusy ? <Spinner size="sm" color="current" /> : null}
              Сохранить пароль
            </Button>
          </Card.Content>
        </Card>
      ) : null}
    </div>
  );
}
