import type { UserInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Chip,
  Description,
  Drawer,
  FieldError,
  Input,
  Label,
  SearchField,
  Spinner,
  Switch,
  Table,
  TextField,
  toast,
} from '@heroui/react';
import { Plus, RefreshCw, ShieldAlert, Trash2, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { fmtDate, users } from '../api.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { IconButton } from '../components/IconButton.js';
import { PageHeader } from '../components/PageHeader.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{1,39}$/i;

export function UsersPage() {
  const { me, confirm } = useApp();
  const [list, setList] = useState<UserInfo[] | null>(null);
  const [query, setQuery] = useState('');

  // Create drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [login, setLogin] = useState('');
  const [pass, setPass] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [touchedLogin, setTouchedLogin] = useState(false);
  const [touchedPass, setTouchedPass] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      setList(await users.list());
    });
  }, []);

  useEffect(() => {
    if (me?.isAdmin) void load();
  }, [load, me?.isAdmin]);

  const filtered = useMemo(() => {
    if (!list) return [];
    const q = query.trim().toLowerCase();
    return list.filter((u) => !q || u.login.toLowerCase().includes(q));
  }, [list, query]);

  if (me && !me.isAdmin) {
    return (
      <Card className="border border-border">
        <EmptyBox
          icon={<ShieldAlert className="size-6" />}
          title={wt('users.title')}
          description={wt('users.forbidden')}
        />
      </Card>
    );
  }

  const loginErr = touchedLogin && !LOGIN_RE.test(login.trim()) ? wt('users.errLogin') : null;
  const passErr = touchedPass && pass.length < 8 ? wt('users.errPass') : null;

  const openDrawer = () => {
    setLogin('');
    setPass('');
    setIsAdmin(false);
    setTouchedLogin(false);
    setTouchedPass(false);
    setDrawerOpen(true);
  };

  const handleCreate = async () => {
    setTouchedLogin(true);
    setTouchedPass(true);
    if (busy || !LOGIN_RE.test(login.trim()) || pass.length < 8) return;
    await runGuarded(async () => {
      setBusy(true);
      try {
        const cleanLogin = login.trim();
        await users.create({ login: cleanLogin, password: pass, isAdmin });
        toast.success(wt('users.createdToast', { login: cleanLogin }));
        setDrawerOpen(false);
        await load();
      } finally {
        setBusy(false);
      }
    });
  };

  return (
    <div>
      <PageHeader
        title={wt('users.title')}
        subtitle={wt('users.subtitle')}
        actions={
          <Button variant="primary" onPress={openDrawer}>
            <Plus className="size-4" />
            {wt('users.createBtn')}
          </Button>
        }
      />

      <div className="mb-4 flex items-center justify-between gap-3">
        <SearchField value={query} onChange={setQuery} className="w-full max-w-xs">
          <Label className="sr-only">{wt('common.search')}</Label>
          <SearchField.Group>
            <SearchField.SearchIcon />
            <SearchField.Input placeholder={wt('common.searchPh')} data-search-input="true" />
            <SearchField.ClearButton />
          </SearchField.Group>
        </SearchField>
        <IconButton label={wt('common.refresh')} onPress={() => void load()}>
          <RefreshCw className="size-4" />
        </IconButton>
      </div>

      {list === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : filtered.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Users className="size-6" />}
            title={wt('vaults.filteredEmptyTitle')}
            description={wt('vaults.filteredEmptyDesc')}
            action={
              <Button size="sm" variant="secondary" onPress={() => setQuery('')}>
                {wt('common.clearFilters')}
              </Button>
            }
          />
        </Card>
      ) : (
        <Table variant="secondary" className="border border-border rounded-2xl bg-surface overflow-hidden">
          <Table.ScrollContainer>
            <Table.Content aria-label={wt('users.title')}>
              <Table.Header>
                <Table.Column isRowHeader>{wt('users.colLogin')}</Table.Column>
                <Table.Column>{wt('users.colRole')}</Table.Column>
                <Table.Column>{wt('users.colCreated')}</Table.Column>
                <Table.Column className="text-right">{''}</Table.Column>
              </Table.Header>
              <Table.Body>
                {filtered.map((u) => {
                  const isSelf = u.id === me?.id;
                  return (
                    <Table.Row key={u.id} id={u.id}>
                      <Table.Cell>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold">{u.login}</span>
                          {isSelf ? (
                            <Chip size="sm" color="accent" variant="soft">
                              {wt('users.currentBadge')}
                            </Chip>
                          ) : null}
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <Chip
                          size="sm"
                          color={u.isAdmin ? 'accent' : 'default'}
                          variant={u.isAdmin ? 'soft' : 'secondary'}
                        >
                          {wt(u.isAdmin ? 'users.adminLabel' : 'users.memberLabel')}
                        </Chip>
                      </Table.Cell>
                      <Table.Cell className="text-muted tabular-nums">
                        {fmtDate(u.createdAt)}
                      </Table.Cell>
                      <Table.Cell className="text-right">
                        {!isSelf ? (
                          <Button
                            size="sm"
                            variant="danger-soft"
                            onPress={() => {
                              void (async () => {
                                if (
                                  !(await confirm({
                                    title: wt('users.deleteTitle', { login: u.login }),
                                    body: wt('users.confirmDelete', { login: u.login }),
                                    confirmLabel: wt('common.delete'),
                                    danger: true,
                                  }))
                                )
                                  return;
                                await runGuarded(async () => {
                                  await users.remove(u.id);
                                  await load();
                                });
                              })();
                            }}
                          >
                            <Trash2 className="size-3.5" />
                            {wt('common.delete')}
                          </Button>
                        ) : null}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
          <Table.Footer className="text-muted border-t border-border px-4 py-2.5 text-xs">
            {wt('common.itemsCount', { shown: filtered.length, total: list.length })}
          </Table.Footer>
        </Table>
      )}

      <Drawer isOpen={drawerOpen} onOpenChange={setDrawerOpen}>
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="right">
            <Drawer.Dialog className="sm:w-[440px]">
              <Drawer.Header className="flex items-start justify-between gap-2">
                <div>
                  <Drawer.Heading>{wt('users.createDrawerTitle')}</Drawer.Heading>
                  <p className="text-muted mt-1 text-xs">{wt('users.createDrawerSub')}</p>
                </div>
                <Drawer.CloseTrigger />
              </Drawer.Header>
              <Drawer.Body className="space-y-4">
                <TextField
                  value={login}
                  onChange={setLogin}
                  isInvalid={Boolean(loginErr)}
                  isRequired
                  fullWidth
                >
                  <Label>{wt('users.loginLabel')}</Label>
                  <Input
                    fullWidth
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={wt('users.loginPh')}
                    onBlur={() => setTouchedLogin(true)}
                  />
                  {!loginErr ? <Description>{wt('users.loginHint')}</Description> : null}
                  {loginErr ? <FieldError>{loginErr}</FieldError> : null}
                </TextField>

                <PasswordInput
                  label={wt('users.passLabel')}
                  value={pass}
                  onChange={setPass}
                  onBlur={() => setTouchedPass(true)}
                  placeholder={wt('users.passPh')}
                  autoComplete="new-password"
                  description={wt('users.passHint')}
                  error={passErr}
                  isRequired
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreate();
                  }}
                />

                <div className="bg-surface-secondary border-border rounded-xl border p-3.5">
                  <Switch isSelected={isAdmin} onChange={setIsAdmin}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('users.isAdmin')}</Label>
                    </Switch.Content>
                    <Description>{wt('users.isAdminHint')}</Description>
                  </Switch>
                </div>
              </Drawer.Body>
              <Drawer.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={() => setDrawerOpen(false)}>
                  {wt('common.cancel')}
                </Button>
                <Button variant="primary" isDisabled={busy} onPress={() => void handleCreate()}>
                  {busy ? <Spinner size="sm" color="current" /> : <Plus className="size-4" />}
                  {wt('users.createBtn')}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
