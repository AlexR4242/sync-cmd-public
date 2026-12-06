import { DEFAULT_KDF, deriveVaultKeys, makeKeyCheck, newSalt, webCrypto } from '@sync-cmd/engine';
import type { VaultInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Checkbox,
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
  Tabs,
  TextField,
  toast,
} from '@heroui/react';
import {
  ChevronRight,
  FileText,
  KeyRound,
  Lock,
  MonitorSmartphone,
  Plus,
  Search,
  Unlock,
  Vault,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { vaults } from '../api.js';
import { CopyButton } from '../components/CopyButton.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { PageHeader } from '../components/PageHeader.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';
import { evaluatePassphrase, generatePassphrase } from '../password.js';
import { StartGuide } from './StartGuide.js';

type VaultFilter = 'all' | 'plain' | 'e2ee';

export function VaultsPage() {
  const { navigate, refreshVaults } = useApp();
  const [list, setList] = useState<VaultInfo[] | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<VaultFilter>('all');

  // Create vault Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [touchedName, setTouchedName] = useState(false);
  const [e2ee, setE2ee] = useState(false);
  const [pw1, setPw1] = useState('');
  const [pw2, setPw2] = useState('');
  const [touchedPw1, setTouchedPw1] = useState(false);
  const [touchedPw2, setTouchedPw2] = useState(false);
  const [generatedPhrase, setGeneratedPhrase] = useState<string | null>(null);
  const [genSaved, setGenSaved] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      const data = await refreshVaults();
      setList(data);
    });
  }, [refreshVaults]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDrawer = () => {
    setNewName('');
    setTouchedName(false);
    setE2ee(false);
    setPw1('');
    setPw2('');
    setTouchedPw1(false);
    setTouchedPw2(false);
    setGeneratedPhrase(null);
    setGenSaved(false);
    setDrawerOpen(true);
  };

  const nameErr = touchedName && !newName.trim() ? wt('vaults.errNoName') : null;
  const pw1Err = touchedPw1 && e2ee && pw1.length < 8 ? wt('vaults.errShortPhrase') : null;
  const pw2Err = touchedPw2 && e2ee && pw2 !== pw1 ? wt('vaults.errMismatchPhrase') : null;
  const strength = e2ee && pw1 ? evaluatePassphrase(pw1) : null;

  const handleGenerate = () => {
    const fresh = generatePassphrase();
    setGeneratedPhrase(fresh);
    setPw1(fresh);
    setPw2(fresh);
    setTouchedPw1(false);
    setTouchedPw2(false);
    setGenSaved(false);
  };

  const handleCreate = async () => {
    setTouchedName(true);
    if (e2ee) {
      setTouchedPw1(true);
      setTouchedPw2(true);
    }
    if (creating || !newName.trim()) return;
    if (e2ee && (pw1.length < 8 || pw2 !== pw1)) return;

    await runGuarded(async () => {
      if (e2ee && generatedPhrase && pw1 === generatedPhrase && !genSaved) {
        throw new Error(wt('vaults.errConfirmGen'));
      }
      setCreating(true);
      try {
        let body: Record<string, unknown> = { name: newName.trim(), e2ee: false };
        if (e2ee) {
          const kdfSalt = newSalt(webCrypto);
          const keys = await deriveVaultKeys(webCrypto, pw1, kdfSalt, DEFAULT_KDF);
          body = {
            ...body,
            e2ee: true,
            kdfSalt,
            kdfParams: DEFAULT_KDF,
            keyCheck: await makeKeyCheck(webCrypto, keys),
          };
        }
        const created = await vaults.create(body);
        toast.success(wt('vaults.createdToast', { name: created.name }));
        setDrawerOpen(false);
        await load();
      } finally {
        setCreating(false);
      }
    });
  };

  const filtered = useMemo(() => {
    if (!list) return [];
    const q = query.trim().toLowerCase();
    return list.filter((v) => {
      if (filter === 'plain' && v.e2ee) return false;
      if (filter === 'e2ee' && !v.e2ee) return false;
      if (q && !v.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [filter, list, query]);

  const kpis = useMemo(() => {
    const items = list ?? [];
    return {
      total: items.length,
      files: items.reduce((s, v) => s + v.fileCount, 0),
      devices: items.reduce((s, v) => s + (v.deviceCount ?? 0), 0),
      e2ee: items.filter((v) => v.e2ee).length,
    };
  }, [list]);

  return (
    <div>
      <PageHeader
        title={wt('vaults.title')}
        subtitle={wt('vaults.subtitle')}
        actions={
          <Button variant="primary" onPress={openDrawer}>
            <Plus className="size-4" />
            {wt('vaults.newToggle')}
          </Button>
        }
      />

      {list === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : (
        <>
          {list.length > 0 ? (
            <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
              {[
                {
                  label: wt('vaults.kpiTotal'),
                  value: kpis.total,
                  icon: <Vault className="size-4 text-accent" />,
                },
                {
                  label: wt('vaults.kpiFiles'),
                  value: kpis.files,
                  icon: <FileText className="size-4 text-accent" />,
                },
                {
                  label: wt('vaults.kpiDevices'),
                  value: kpis.devices,
                  icon: <MonitorSmartphone className="size-4 text-accent" />,
                },
                {
                  label: wt('vaults.kpiE2ee'),
                  value: kpis.e2ee,
                  icon: <Lock className="size-4 text-accent" />,
                },
              ].map((stat) => (
                <Card key={stat.label} className="border border-border">
                  <Card.Content className="flex flex-col gap-2 p-3.5 sm:p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted text-xs font-medium leading-snug">
                        {stat.label}
                      </span>
                      <div className="bg-surface-secondary flex size-8 shrink-0 items-center justify-center rounded-lg border border-border">
                        {stat.icon}
                      </div>
                    </div>
                    <div className="text-foreground tabular-nums text-2xl font-semibold">
                      {stat.value}
                    </div>
                  </Card.Content>
                </Card>
              ))}
            </div>
          ) : null}

          <StartGuide vaultsList={list} />

          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <SearchField value={query} onChange={setQuery} className="w-full sm:max-w-xs">
              <Label className="sr-only">{wt('common.search')}</Label>
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input
                  placeholder={wt('common.searchPh')}
                  data-search-input="true"
                />
                <SearchField.ClearButton />
              </SearchField.Group>
            </SearchField>

            <Tabs
              selectedKey={filter}
              onSelectionChange={(k) => setFilter(String(k) as VaultFilter)}
              className="max-w-full overflow-x-auto"
            >
              <Tabs.ListContainer>
                <Tabs.List aria-label={wt('vaults.colSecurity')}>
                  <Tabs.Tab id="all" className="whitespace-nowrap">
                    {wt('vaults.filterAll')}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="plain" className="whitespace-nowrap">
                    {wt('vaults.filterPlain')}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                  <Tabs.Tab id="e2ee" className="whitespace-nowrap">
                    {wt('vaults.filterE2ee')}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                </Tabs.List>
              </Tabs.ListContainer>
            </Tabs>
          </div>

          {list.length === 0 ? (
            <Card className="border border-border">
              <EmptyBox
                icon={<Vault className="size-6" />}
                title={wt('vaults.emptyTitle')}
                description={wt('vaults.empty')}
                action={
                  <Button variant="primary" onPress={openDrawer}>
                    <Plus className="size-4" />
                    {wt('vaults.newToggle')}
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
            <>
              <div className="sm:hidden">
                <Card className="border border-border overflow-hidden">
                  <div className="divide-y divide-border">
                    {filtered.map((v) => (
                      <a
                        key={v.id}
                        href={`#/vault/${v.id}`}
                        className="hover:bg-surface-secondary flex items-center justify-between gap-3 px-4 py-3.5 transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-foreground truncate font-semibold">{v.name}</span>
                            {v.role && v.role !== 'admin' ? (
                              <Chip size="sm" variant="secondary">
                                {v.role}
                              </Chip>
                            ) : null}
                            {v.e2ee ? (
                              <Chip size="sm" color="accent" variant="soft" className="gap-1.5">
                                <Lock className="size-3" />
                                E2EE
                              </Chip>
                            ) : (
                              <Chip size="sm" variant="secondary" className="gap-1.5">
                                <Unlock className="size-3" />
                                {wt('vaults.plain')}
                              </Chip>
                            )}
                          </div>
                          <div className="text-muted mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
                            <span className="inline-flex items-center gap-1">
                              <FileText className="size-3.5" />
                              {wt('vaults.colFiles')}: {v.fileCount}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <MonitorSmartphone className="size-3.5" />
                              {wt('vaults.colDevices')}: {v.deviceCount ?? 0}
                            </span>
                            <span>{`seq ${v.headSeq}`}</span>
                          </div>
                        </div>
                        <ChevronRight className="text-muted size-4 shrink-0" />
                      </a>
                    ))}
                  </div>
                  <div className="text-muted border-t border-border px-4 py-2.5 text-xs">
                    {wt('common.itemsCount', { shown: filtered.length, total: list.length })}
                  </div>
                </Card>
              </div>

              <div className="hidden sm:block">
                <Table variant="secondary" className="border border-border rounded-2xl bg-surface overflow-hidden">
                  <Table.ScrollContainer>
                    <Table.Content
                      aria-label={wt('vaults.title')}
                      selectionMode="none"
                      onRowAction={(key) => navigate(`#/vault/${String(key)}`)}
                    >
                      <Table.Header>
                        <Table.Column isRowHeader>{wt('vaults.colName')}</Table.Column>
                        <Table.Column>{wt('vaults.colSecurity')}</Table.Column>
                        <Table.Column>{wt('vaults.colFiles')}</Table.Column>
                        <Table.Column>{wt('vaults.colDevices')}</Table.Column>
                        <Table.Column>{wt('vaults.colSeq')}</Table.Column>
                        <Table.Column className="w-10 text-right">{''}</Table.Column>
                      </Table.Header>
                      <Table.Body>
                        {filtered.map((v) => (
                          <Table.Row key={v.id} id={v.id} className="cursor-pointer">
                            <Table.Cell>
                              <div className="flex items-center gap-2">
                                <a
                                  href={`#/vault/${v.id}`}
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-foreground hover:text-accent font-semibold"
                                >
                                  {v.name}
                                </a>
                                {v.role && v.role !== 'admin' ? (
                                  <Chip size="sm" variant="secondary">
                                    {v.role}
                                  </Chip>
                                ) : null}
                              </div>
                            </Table.Cell>
                            <Table.Cell>
                              {v.e2ee ? (
                                <Chip size="sm" color="accent" variant="soft" className="gap-1.5">
                                  <Lock className="size-3" />
                                  E2EE
                                </Chip>
                              ) : (
                                <Chip size="sm" variant="secondary" className="gap-1.5">
                                  <Unlock className="size-3" />
                                  {wt('vaults.plain')}
                                </Chip>
                              )}
                            </Table.Cell>
                            <Table.Cell className="tabular-nums">{v.fileCount}</Table.Cell>
                            <Table.Cell className="tabular-nums">{v.deviceCount ?? 0}</Table.Cell>
                            <Table.Cell className="text-muted tabular-nums">{`seq ${v.headSeq}`}</Table.Cell>
                            <Table.Cell className="text-right">
                              <ChevronRight className="text-muted inline size-4" />
                            </Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                  <Table.Footer className="text-muted border-t border-border px-4 py-2.5 text-xs">
                    {wt('common.itemsCount', { shown: filtered.length, total: list.length })}
                  </Table.Footer>
                </Table>
              </div>
            </>
          )}
        </>
      )}

      <Drawer isOpen={drawerOpen} onOpenChange={setDrawerOpen}>
        <Drawer.Backdrop variant="blur">
          <Drawer.Content placement="right">
            <Drawer.Dialog className="sm:w-[440px]">
              <Drawer.Header className="flex items-start justify-between gap-2">
                <div>
                  <Drawer.Heading>{wt('vaults.newTitle')}</Drawer.Heading>
                  <p className="text-muted mt-1 text-xs">{wt('vaults.newSubtitle')}</p>
                </div>
                <Drawer.CloseTrigger />
              </Drawer.Header>
              <Drawer.Body className="space-y-4">
                <TextField
                  value={newName}
                  onChange={setNewName}
                  isInvalid={Boolean(nameErr)}
                  isRequired
                  fullWidth
                >
                  <Label>{wt('vaults.newNameLabel')}</Label>
                  <Input
                    fullWidth
                    autoFocus
                    autoComplete="off"
                    placeholder={wt('vaults.newPh')}
                    onBlur={() => setTouchedName(true)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e2ee) void handleCreate();
                    }}
                  />
                  {nameErr ? <FieldError>{nameErr}</FieldError> : null}
                </TextField>

                <div className="bg-surface-secondary border-border rounded-xl border p-3.5">
                  <Switch
                    isSelected={e2ee}
                    onChange={(sel) => {
                      setE2ee(sel);
                      if (!sel) {
                        setGeneratedPhrase(null);
                        setGenSaved(false);
                        setTouchedPw1(false);
                        setTouchedPw2(false);
                      }
                    }}
                  >
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Label>{wt('vaults.e2ee')}</Label>
                    </Switch.Content>
                    <Description>{wt('vaults.e2eeHint')}</Description>
                  </Switch>
                </div>

                {e2ee ? (
                  <div className="border-border space-y-3 rounded-xl border p-3.5">
                    <PasswordInput
                      label={wt('vaults.phraseLabel')}
                      value={pw1}
                      onChange={(val) => {
                        setPw1(val);
                        if (generatedPhrase && val !== generatedPhrase) {
                          setGeneratedPhrase(null);
                          setGenSaved(false);
                        }
                      }}
                      onBlur={() => setTouchedPw1(true)}
                      placeholder={wt('vaults.phrasePh')}
                      autoComplete="new-password"
                      description={wt('vaults.phraseHint')}
                      error={pw1Err}
                      isRequired
                    />

                    <PasswordInput
                      label={wt('vaults.phrase2Label')}
                      value={pw2}
                      onChange={setPw2}
                      onBlur={() => setTouchedPw2(true)}
                      placeholder={wt('vaults.phrase2Ph')}
                      autoComplete="new-password"
                      error={pw2Err}
                      isRequired
                    />

                    <div className="flex items-center justify-between gap-2">
                      <Button size="sm" variant="secondary" onPress={handleGenerate}>
                        <KeyRound className="size-3.5" />
                        {wt('vaults.genBtn')}
                      </Button>
                    </div>

                    <p
                      className={`text-xs ${
                        strength
                          ? strength.level === 'strong'
                            ? 'text-success font-medium'
                            : strength.level === 'weak'
                              ? 'text-danger'
                              : 'text-muted'
                          : 'text-muted'
                      }`}
                    >
                      {strength ? strength.hint : wt('vaults.genPrompt')}
                    </p>

                    {generatedPhrase ? (
                      <div className="bg-surface-secondary border-border space-y-2.5 rounded-xl border p-3">
                        <div className="flex items-center justify-between gap-2">
                          <code className="font-mono text-xs font-semibold break-all">
                            {generatedPhrase}
                          </code>
                          <CopyButton text={generatedPhrase} />
                        </div>
                        <Checkbox isSelected={genSaved} onChange={setGenSaved}>
                          <Checkbox.Content>
                            <Checkbox.Control>
                              <Checkbox.Indicator />
                            </Checkbox.Control>
                            <span className="text-xs">{wt('vaults.genSaved')}</span>
                          </Checkbox.Content>
                        </Checkbox>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </Drawer.Body>
              <Drawer.Footer className="flex justify-end gap-2">
                <Button variant="tertiary" onPress={() => setDrawerOpen(false)}>
                  {wt('common.cancel')}
                </Button>
                <Button variant="primary" isDisabled={creating} onPress={() => void handleCreate()}>
                  {creating ? <Spinner size="sm" color="current" /> : <Plus className="size-4" />}
                  {creating ? wt('common.creating') : wt('vaults.newToggle')}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}
