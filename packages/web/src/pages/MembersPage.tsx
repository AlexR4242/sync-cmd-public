import type { VaultInfo, VaultMember, VaultRole } from '@sync-cmd/protocol';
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
  Table,
  TextField,
  toast,
} from '@heroui/react';
import { Check, Plus, RefreshCw, Users } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fmtDate, members } from '../api.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { IconButton } from '../components/IconButton.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';

export function MembersPage({ v }: { v: VaultInfo }) {
  const { confirm } = useApp();
  const [list, setList] = useState<VaultMember[] | null>(null);

  // Add drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [login, setLogin] = useState('');
  const [role, setRole] = useState<VaultRole>('write');
  const [touchedLogin, setTouchedLogin] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      setList(await members.list(v.id));
    });
  }, [v.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDrawer = () => {
    setLogin('');
    setRole('write');
    setTouchedLogin(false);
    setDrawerOpen(true);
  };

  const loginErr = touchedLogin && !login.trim() ? wt('members.errNoLogin') : null;

  const handleAdd = async () => {
    setTouchedLogin(true);
    if (busy || !login.trim()) return;
    await runGuarded(async () => {
      setBusy(true);
      try {
        const cleanLogin = login.trim();
        await members.upsert(v.id, { login: cleanLogin, role });
        toast.success(wt('members.updatedToast', { login: cleanLogin }));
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
        title={wt('members.title')}
        subtitle={wt('members.subtitle')}
        actions={
          <>
            <IconButton label={wt('common.refresh')} onPress={() => void load()}>
              <RefreshCw className="size-4" />
            </IconButton>
            <Button variant="primary" onPress={openDrawer}>
              <Plus className="size-4" />
              {wt('members.addBtn')}
            </Button>
          </>
        }
      />

      {list === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : list.length === 0 ? (
        <Card className="border border-border">
          <EmptyBox
            icon={<Users className="size-6" />}
            title={wt('members.title')}
            description={wt('members.subtitle')}
            action={
              <Button variant="primary" onPress={openDrawer}>
                <Plus className="size-4" />
                {wt('members.addBtn')}
              </Button>
            }
          />
        </Card>
      ) : (
        <Table variant="secondary" className="border border-border rounded-2xl bg-surface overflow-hidden">
          <Table.ScrollContainer>
            <Table.Content aria-label={wt('members.title')}>
              <Table.Header>
                <Table.Column isRowHeader>{wt('users.colLogin')}</Table.Column>
                <Table.Column>{wt('devices.role')}</Table.Column>
                <Table.Column>{wt('users.colCreated')}</Table.Column>
                <Table.Column className="text-right">{''}</Table.Column>
              </Table.Header>
              <Table.Body>
                {list.map((m) => (
                  <Table.Row key={m.userId} id={m.userId}>
                    <Table.Cell className="font-semibold">{m.login}</Table.Cell>
                    <Table.Cell>
                      {m.isOwner ? (
                        <Chip size="sm" color="accent" variant="soft">
                          admin
                        </Chip>
                      ) : (
                        <Select
                          value={m.role}
                          onChange={(k) => {
                            if (!k) return;
                            const nextRole = String(k) as VaultRole;
                            void runGuarded(async () => {
                              await members.upsert(v.id, { login: m.login, role: nextRole });
                              toast.success(wt('members.updatedToast', { login: m.login }));
                              await load();
                            });
                          }}
                          className="w-32"
                        >
                          <Label className="sr-only">{`${wt('members.roleLabel')} — ${m.login}`}</Label>
                          <Select.Trigger>
                            <Select.Value />
                            <Select.Indicator />
                          </Select.Trigger>
                          <Select.Popover>
                            <ListBox>
                              <ListBox.Item id="write" textValue={wt('role.write')}>
                                {wt('role.write')}
                                <ListBox.ItemIndicator />
                              </ListBox.Item>
                              <ListBox.Item id="read" textValue={wt('role.read')}>
                                {wt('role.read')}
                                <ListBox.ItemIndicator />
                              </ListBox.Item>
                              <ListBox.Item id="admin" textValue={wt('role.admin')}>
                                {wt('role.admin')}
                                <ListBox.ItemIndicator />
                              </ListBox.Item>
                            </ListBox>
                          </Select.Popover>
                        </Select>
                      )}
                    </Table.Cell>
                    <Table.Cell className="text-muted tabular-nums text-xs">
                      {fmtDate(m.createdAt)}
                    </Table.Cell>
                    <Table.Cell className="text-right">
                      {m.isOwner ? (
                        <Chip size="sm" color="accent" variant="soft">
                          {wt('members.ownerTag')}
                        </Chip>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger-soft"
                          onPress={() => {
                            void (async () => {
                              if (
                                !(await confirm({
                                  title: wt('members.confirmRemoveTitle', { login: m.login }),
                                  body: wt('members.confirmRemove', { login: m.login }),
                                  confirmLabel: wt('members.removeBtn'),
                                  danger: true,
                                }))
                              )
                                return;
                              await runGuarded(async () => {
                                await members.remove(v.id, m.userId);
                                await load();
                              });
                            })();
                          }}
                        >
                          {wt('members.removeBtn')}
                        </Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
          <Table.Footer className="text-muted border-t border-border px-4 py-2.5 text-xs">
            {wt('common.itemsCount', { shown: list.length, total: list.length })}
          </Table.Footer>
        </Table>
      )}

      <Drawer isOpen={drawerOpen} onOpenChange={setDrawerOpen}>
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="right">
            <Drawer.Dialog className="sm:w-[440px]">
              <Drawer.Header className="flex items-start justify-between gap-2">
                <div>
                  <Drawer.Heading>{wt('members.addTitle')}</Drawer.Heading>
                  <p className="text-muted mt-1 text-xs">{wt('members.addSub')}</p>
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
                  <Label>{wt('members.loginLabel')}</Label>
                  <Input
                    fullWidth
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={wt('members.loginPh')}
                    onBlur={() => setTouchedLogin(true)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleAdd();
                    }}
                  />
                  {loginErr ? <FieldError>{loginErr}</FieldError> : null}
                </TextField>

                <Select
                  value={role}
                  onChange={(k) => {
                    if (k) setRole(String(k) as VaultRole);
                  }}
                  fullWidth
                >
                  <Label>{wt('members.roleLabel')}</Label>
                  <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      <ListBox.Item id="write" textValue={wt('role.write')}>
                        {wt('role.write')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                      <ListBox.Item id="read" textValue={wt('role.read')}>
                        {wt('role.read')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                      <ListBox.Item id="admin" textValue={wt('role.admin')}>
                        {wt('role.admin')}
                        <ListBox.ItemIndicator />
                      </ListBox.Item>
                    </ListBox>
                  </Select.Popover>
                  <Description>{wt('members.roleDesc')}</Description>
                </Select>
              </Drawer.Body>
              <Drawer.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={() => setDrawerOpen(false)}>
                  {wt('common.cancel')}
                </Button>
                <Button variant="primary" isDisabled={busy} onPress={() => void handleAdd()}>
                  {busy ? <Spinner size="sm" color="current" /> : <Check className="size-4" />}
                  {wt('members.saveBtn')}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
