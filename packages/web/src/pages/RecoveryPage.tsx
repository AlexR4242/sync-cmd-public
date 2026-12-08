import {
  downloadBlob,
  isConflictCopyPath,
  isTextPath,
  originalPathFromConflict,
  type VaultCipher,
} from '@sync-cmd/engine';
import type { EntryState, OplogEntry, VaultInfo } from '@sync-cmd/protocol';
import { Button, Card, Chip, Label, SearchField, Spinner, Tabs, toast } from '@heroui/react';
import { ArrowLeft, GitCompare, History, RotateCcw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { fmtBytes, fmtDate, vaults } from '../api.js';
import { DiffView } from '../components/DiffView.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';
import { decodeEntries, listAllEntries, makeTransfer, type DecodedEntry } from '../lib/vaultHelpers.js';

export type RecoveryTab = 'history' | 'trash' | 'conflicts';

async function restoreVersion(
  v: VaultInfo,
  cipher: VaultCipher,
  path: string,
  current: EntryState | null,
  ver: OplogEntry,
): Promise<boolean> {
  let ok = false;
  await runGuarded(async () => {
    const wire = await cipher.toWire(path);
    const op: Record<string, unknown> = {
      op: 'put',
      path: wire,
      kind: 'file',
      hash: ver.hash,
      size: ver.size,
      mtime: Date.now(),
      prevSeq: current ? current.seq : null,
    };
    if (cipher.e2ee) {
      op.pathKey = await cipher.serverPathKey(path);
      op.text = isTextPath(path);
    }
    const r = await vaults.commit(v.id, [op]);
    const res = r.results[0] as { status?: string };
    if (res.status) throw new Error(wt('err.serverGeneric'));
    toast.success(wt('history.restoredToast'));
    ok = true;
  });
  return ok;
}

/**
 * Восстановление записи из корзины. У папок нет содержимого и истории блобов —
 * их возвращаем отдельной put-операцией; файлы поднимаем из последней версии.
 */
async function restoreTrashEntry(
  v: VaultInfo,
  cipher: VaultCipher,
  it: DecodedEntry,
): Promise<boolean> {
  let ok = false;
  await runGuarded(async () => {
    const wire = await cipher.toWire(it.path);
    const isDir = it.entry.kind === 'dir';
    let op: Record<string, unknown>;
    if (isDir) {
      op = {
        op: 'put',
        path: wire,
        kind: 'dir',
        hash: null,
        size: 0,
        mtime: Date.now(),
        prevSeq: it.entry.seq,
      };
    } else {
      const hist = await vaults.history(v.id, it.entry.path);
      const last = hist.versions.find((x) => x.op !== 'delete' && x.hash);
      if (!last) throw new Error(wt('trash.contentExpired'));
      op = {
        op: 'put',
        path: wire,
        kind: 'file',
        hash: last.hash,
        size: last.size,
        mtime: Date.now(),
        prevSeq: it.entry.seq,
      };
    }
    if (cipher.e2ee) {
      op.pathKey = await cipher.serverPathKey(it.path);
      if (!isDir) op.text = isTextPath(it.path);
    }
    const r = await vaults.commit(v.id, [op]);
    const res = r.results[0] as { status?: string };
    if (res.status) throw new Error(wt('err.serverGeneric'));
    toast.success(wt('history.restoredToast'));
    ok = true;
  });
  return ok;
}

function HistoryPanel({ v, cipher }: { v: VaultInfo; cipher: VaultCipher }) {
  const tr = useMemo(() => makeTransfer(v, cipher), [v, cipher]);
  const [items, setItems] = useState<DecodedEntry[] | null>(null);
  const [query, setQuery] = useState('');
  const [activeItem, setActiveItem] = useState<DecodedEntry | null>(null);
  const [versions, setVersions] = useState<OplogEntry[] | null>(null);
  const [previewState, setPreviewState] = useState<
    | { kind: 'text'; text: string }
    | { kind: 'diff'; before: string; after: string }
    | null
  >(null);

  useEffect(() => {
    void runGuarded(async () => {
      const raw = await listAllEntries(v.id);
      setItems(await decodeEntries(raw, cipher));
    });
  }, [cipher, v.id]);

  const openHistory = useCallback(
    async (it: DecodedEntry) => {
      setActiveItem(it);
      setVersions(null);
      setPreviewState(null);
      await runGuarded(async () => {
        const res = await vaults.history(v.id, it.entry.path);
        setVersions(res.versions);
      });
    },
    [v.id],
  );

  const loadText = async (hash: string) =>
    new TextDecoder().decode(await downloadBlob(tr, hash));

  const filtered = useMemo(() => {
    if (!items) return [];
    const q = query.trim().toLowerCase();
    return items.filter((x) => !q || x.path.toLowerCase().includes(q));
  }, [items, query]);

  if (items === null) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
      <aside className={`flex flex-col gap-2.5 ${activeItem ? 'hidden lg:flex' : 'flex'}`}>
        <SearchField value={query} onChange={setQuery} fullWidth>
          <Label className="sr-only">{wt('common.search')}</Label>
          <SearchField.Group>
            <SearchField.SearchIcon />
            <SearchField.Input placeholder={wt('history.searchPh')} data-search-input="true" />
            <SearchField.ClearButton />
          </SearchField.Group>
        </SearchField>

        <Card className="border border-border max-h-[65dvh] overflow-y-auto">
          {filtered.length === 0 ? (
            <EmptyBox
              icon={<History className="size-5" />}
              title={wt('history.empty')}
              description={wt('vaults.filteredEmptyDesc')}
              action={
                query ? (
                  <Button size="sm" variant="secondary" onPress={() => setQuery('')}>
                    {wt('common.clearFilters')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="divide-y divide-border">
              {filtered.slice(0, 300).map((it) => (
                <button
                  key={it.path}
                  type="button"
                  onClick={() => void openHistory(it)}
                  className={`flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm transition-colors ${
                    activeItem?.path === it.path
                      ? 'bg-accent/12 text-accent font-medium'
                      : 'hover:bg-surface-secondary text-foreground'
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">{it.path}</span>
                  <span className="text-muted tabular-nums shrink-0 text-xs">
                    {fmtBytes(it.entry.size)}
                  </span>
                </button>
              ))}
              {filtered.length > 300 ? (
                <div className="text-muted px-3.5 py-2.5 text-xs">
                  {wt('history.shownLimit', { total: filtered.length })}
                </div>
              ) : null}
            </div>
          )}
        </Card>
      </aside>

      <Card className={`border border-border min-w-0 ${activeItem ? 'flex' : 'hidden lg:flex'}`}>
        <Card.Content className="p-5 space-y-4">
          {!activeItem ? (
            <EmptyBox
              icon={<History className="size-6" />}
              title={wt('tabs.history')}
              description={wt('history.pick')}
            />
          ) : (
            <>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="lg:hidden"
                  onPress={() => setActiveItem(null)}
                >
                  <ArrowLeft className="size-4" />
                  {wt('notes.backToList')}
                </Button>
                <h2 className="text-foreground truncate text-base font-semibold">
                  {activeItem.path}
                </h2>
              </div>

              {versions === null ? (
                <div className="flex justify-center py-8">
                  <Spinner />
                </div>
              ) : (
                <div className="border-border divide-y divide-border rounded-xl border">
                  {versions.map((ver, i) => {
                    const compareVer =
                      i === 0
                        ? versions.slice(1).find((x) => x.op !== 'delete' && x.hash)
                        : versions.slice(0, i).find((x) => x.op !== 'delete' && x.hash);
                    const actor =
                      ver.deviceId === 'panel' ? wt('history.panelActor') : ver.deviceId.slice(0, 12);
                    const sizeOrDel =
                      ver.op === 'delete' ? wt('history.deleted') : fmtBytes(ver.size);
                    return (
                      <div
                        key={ver.seq}
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm"
                      >
                        <div className="flex flex-wrap items-center gap-2 tabular-nums">
                          <span>{`${fmtDate(ver.ts)} · ${actor} · ${sizeOrDel}`}</span>
                          {i === 0 ? (
                            <Chip size="sm" color="accent" variant="soft">
                              {wt('history.current')}
                            </Chip>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {ver.op !== 'delete' && ver.hash && isTextPath(activeItem.path) ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onPress={() => {
                                void runGuarded(async () => {
                                  const txt = await loadText(ver.hash!);
                                  setPreviewState({ kind: 'text', text: txt });
                                });
                              }}
                            >
                              {wt('common.show')}
                            </Button>
                          ) : null}
                          {ver.op !== 'delete' &&
                          ver.hash &&
                          compareVer?.hash &&
                          isTextPath(activeItem.path) ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              onPress={() => {
                                void runGuarded(async () => {
                                  const [a, b] = await Promise.all([
                                    loadText(i === 0 ? compareVer.hash! : ver.hash!),
                                    loadText(i === 0 ? ver.hash! : compareVer.hash!),
                                  ]);
                                  setPreviewState({ kind: 'diff', before: a, after: b });
                                });
                              }}
                            >
                              {wt('history.diff')}
                            </Button>
                          ) : null}
                          {v.role !== 'read' && ver.op !== 'delete' && ver.hash && i > 0 ? (
                            <Button
                              size="sm"
                              variant="primary"
                              onPress={() => {
                                void restoreVersion(
                                  v,
                                  cipher,
                                  activeItem.path,
                                  activeItem.entry,
                                  ver,
                                ).then((ok) => {
                                  if (ok) {
                                    void openHistory({
                                      ...activeItem,
                                      entry: { ...activeItem.entry, seq: activeItem.entry.seq + 1 },
                                    });
                                  }
                                });
                              }}
                            >
                              <RotateCcw className="size-3.5" />
                              {wt('history.restore')}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {previewState?.kind === 'text' ? (
                <pre className="bg-surface-secondary border-border max-h-96 overflow-auto rounded-xl border p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                  {previewState.text}
                </pre>
              ) : null}
              {previewState?.kind === 'diff' ? (
                <DiffView before={previewState.before} after={previewState.after} />
              ) : null}
            </>
          )}
        </Card.Content>
      </Card>
    </div>
  );
}

function TrashPanel({ v, cipher }: { v: VaultInfo; cipher: VaultCipher }) {
  const [items, setItems] = useState<DecodedEntry[] | null>(null);

  const load = useCallback(async () => {
    await runGuarded(async () => {
      const res = await vaults.entries(v.id, { deleted: true, limit: 2000 });
      const decoded = (await decodeEntries(res.entries, cipher)).sort(
        (a, b) => b.entry.ts - a.entry.ts,
      );
      setItems(decoded);
    });
  }, [cipher, v.id]);

  useEffect(() => {
    void load();
  }, [load]);

  if (items === null) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <Card className="border border-border">
        <EmptyBox
          icon={<Trash2 className="size-6" />}
          title={wt('trash.emptyTitle')}
          description={wt('trash.emptyDesc')}
        />
      </Card>
    );
  }

  return (
    <Card className="border border-border overflow-hidden">
      <div className="divide-y divide-border">
        {items.map((it) => (
          <div
            key={it.path}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
          >
            <span className="min-w-0 flex-1 truncate font-medium">{it.path}</span>
            <span className="text-muted tabular-nums text-xs">
              {wt('trash.deletedAt', { date: fmtDate(it.entry.ts) })}
            </span>
            {v.role !== 'read' ? (
              <Button
                size="sm"
                variant="primary"
                onPress={() => {
                  void (async () => {
                    if (await restoreTrashEntry(v, cipher, it)) await load();
                  })();
                }}
              >
                <RotateCcw className="size-3.5" />
                {wt('trash.restore')}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
    </Card>
  );
}

function ConflictsPanel({ v, cipher }: { v: VaultInfo; cipher: VaultCipher }) {
  const { confirm } = useApp();
  const tr = useMemo(() => makeTransfer(v, cipher), [v, cipher]);
  const [all, setAll] = useState<DecodedEntry[] | null>(null);
  const [previews, setPreviews] = useState<
    Record<string, { kind: 'text'; text: string } | { kind: 'diff'; before: string; after: string }>
  >({});

  const load = useCallback(async () => {
    await runGuarded(async () => {
      setAll(await decodeEntries(await listAllEntries(v.id), cipher));
      setPreviews({});
    });
  }, [cipher, v.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const byPath = useMemo(
    () => new Map((all ?? []).map((x) => [x.path.toLowerCase(), x])),
    [all],
  );
  const conflicts = useMemo(
    () =>
      (all ?? [])
        .filter((x) => !x.entry.deleted && isConflictCopyPath(x.path))
        .sort((a, b) => b.entry.ts - a.entry.ts),
    [all],
  );

  const loadText = async (hash: string) =>
    new TextDecoder().decode(await downloadBlob(tr, hash));

  if (all === null) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (conflicts.length === 0) {
    return (
      <Card className="border border-border">
        <EmptyBox
          icon={<GitCompare className="size-6" />}
          title={wt('conflicts.emptyTitle')}
          description={wt('conflicts.emptyDesc')}
        />
      </Card>
    );
  }

  return (
    <Card className="border border-border overflow-hidden">
      <div className="divide-y divide-border">
        {conflicts.map((it) => {
          const origPath = originalPathFromConflict(it.path);
          const orig = origPath ? byPath.get(origPath.toLowerCase()) : undefined;
          const pv = previews[it.path];
          return (
            <div key={it.path} className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-foreground font-semibold text-sm">{it.path}</div>
                  <div className="text-muted tabular-nums text-xs">
                    {`${fmtDate(it.entry.ts)} · ${fmtBytes(it.entry.size)}`}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isTextPath(it.path) ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onPress={() => {
                        void runGuarded(async () => {
                          const text = await loadText(it.entry.hash!);
                          setPreviews((prev) => ({
                            ...prev,
                            [it.path]: { kind: 'text', text },
                          }));
                        });
                      }}
                    >
                      {wt('common.show')}
                    </Button>
                  ) : null}
                  {isTextPath(it.path) && orig?.entry.hash ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onPress={() => {
                        void runGuarded(async () => {
                          const [origText, copyText] = await Promise.all([
                            loadText(orig.entry.hash!),
                            loadText(it.entry.hash!),
                          ]);
                          setPreviews((prev) => ({
                            ...prev,
                            [it.path]: { kind: 'diff', before: origText, after: copyText },
                          }));
                        });
                      }}
                    >
                      {wt('conflicts.compare')}
                    </Button>
                  ) : null}
                  {v.role !== 'read' ? (
                    <Button
                      size="sm"
                      variant="danger-soft"
                      onPress={() => {
                        void (async () => {
                          if (
                            !(await confirm({
                              title: wt('conflicts.deleteTitle', { path: it.path }),
                              body: wt('conflicts.deleteBody'),
                              confirmLabel: wt('conflicts.deleteBtn'),
                              danger: true,
                            }))
                          )
                            return;
                          await runGuarded(async () => {
                            await vaults.commit(v.id, [
                              { op: 'delete', path: it.entry.path, prevSeq: it.entry.seq },
                            ]);
                            toast.success(wt('conflicts.deletedToast', { path: it.path }));
                            await load();
                          });
                        })();
                      }}
                    >
                      {wt('conflicts.deleteBtn')}
                    </Button>
                  ) : null}
                </div>
              </div>
              {pv?.kind === 'text' ? (
                <pre className="bg-surface-secondary border-border max-h-80 overflow-auto rounded-xl border p-3 font-mono text-xs whitespace-pre-wrap">
                  {pv.text}
                </pre>
              ) : null}
              {pv?.kind === 'diff' ? <DiffView before={pv.before} after={pv.after} /> : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function RecoveryPage({
  v,
  cipher,
  active,
}: {
  v: VaultInfo;
  cipher: VaultCipher;
  active: RecoveryTab;
}) {
  const { navigate } = useApp();

  return (
    <div>
      <PageHeader title={wt('vaultNav.historyRecovery')} subtitle={wt('history.subtitle')} />

      <div className="mb-4">
        <Tabs
          selectedKey={active}
          onSelectionChange={(k) => navigate(`#/vault/${v.id}/${String(k)}`)}
        >
          <Tabs.ListContainer>
            <Tabs.List aria-label={wt('vaultNav.historyRecovery')}>
              <Tabs.Tab id="history">
                {wt('tabs.history')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="trash">
                {wt('tabs.trash')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="conflicts">
                {wt('tabs.conflicts')}
                <Tabs.Indicator />
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>
        </Tabs>
      </div>

      {active === 'trash' ? (
        <TrashPanel v={v} cipher={cipher} />
      ) : active === 'conflicts' ? (
        <ConflictsPanel v={v} cipher={cipher} />
      ) : (
        <HistoryPanel v={v} cipher={cipher} />
      )}
    </div>
  );
}
