import { downloadBlob, isTextPath, uploadBytes, type TransferDeps, type VaultCipher } from '@sync-cmd/engine';
import { normalizePath, validatePath, type VaultInfo } from '@sync-cmd/protocol';
import {
  Button,
  Card,
  Input,
  Label,
  SearchField,
  Spinner,
  TextArea,
  TextField,
  toast,
} from '@heroui/react';
import { ArrowLeft, Check, Download, Eye, FileText, Pencil, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, fmtBytes, vaults } from '../api.js';
import { EmptyBox } from '../components/EmptyBox.js';
import { MarkdownView } from '../components/MarkdownView.js';
import { PageHeader } from '../components/PageHeader.js';
import { wt } from '../i18n.js';
import { runGuarded, useApp } from '../lib/appContext.js';
import { decodeEntries, listAllEntries, makeTransfer, type DecodedEntry } from '../lib/vaultHelpers.js';
import { buildZip, type ZipEntryInput } from '../zip.js';

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const pad = (n: number) => String(n).padStart(2, '0');
function stampNow(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

function isMd(path: string): boolean {
  return path.toLowerCase().endsWith('.md');
}

function isObsidian(path: string): boolean {
  return (
    path === '.obsidian' ||
    path.startsWith('.obsidian/') ||
    path.startsWith('.sync-cmd/') ||
    path.startsWith('.trash/')
  );
}

function describeCommitStatus(status: string | undefined): string {
  switch (status) {
    case 'conflict':
      return wt('notes.errConflict');
    case 'collision':
      return wt('notes.errCollision');
    case 'quota':
      return wt('notes.errQuota');
    case 'bad-path':
      return wt('notes.errBadExt');
    default:
      return wt('err.serverGeneric');
  }
}

async function commitPut(
  v: VaultInfo,
  cipher: VaultCipher,
  tr: TransferDeps,
  path: string,
  bytes: Uint8Array,
  prevSeq: number | null,
): Promise<number> {
  const clean = normalizePath(path);
  const err = validatePath(clean);
  if (err) throw new Error(wt('notes.errBadExt'));
  const ref = await uploadBytes(tr, bytes);
  const op: Record<string, unknown> = {
    op: 'put',
    path: await cipher.toWire(clean),
    kind: 'file',
    hash: ref.hash,
    size: ref.size,
    mtime: Date.now(),
    prevSeq,
  };
  if (cipher.e2ee) {
    op.pathKey = (await cipher.serverPathKey(clean))!;
    op.text = isTextPath(clean);
  }
  try {
    const res = await vaults.commit(v.id, [op]);
    const r = res.results[0] as { seq?: number; status?: string } | undefined;
    if (!r || typeof r.seq !== 'number') {
      throw new Error(describeCommitStatus(r?.status));
    }
    return r.seq;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      const body = e.body as { results?: { status?: string }[] } | undefined;
      throw new Error(describeCommitStatus(body?.results?.[0]?.status));
    }
    throw e;
  }
}

type DetailMode = 'empty' | 'view' | 'edit' | 'quick';

export function NotesPage({ v, cipher }: { v: VaultInfo; cipher: VaultCipher }) {
  const { confirm } = useApp();
  const canWrite = v.role !== 'read';
  const tr = useMemo(() => makeTransfer(v, cipher), [v, cipher]);

  const [allFiles, setAllFiles] = useState<DecodedEntry[] | null>(null);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<DetailMode>('empty');
  const [selectedItem, setSelectedItem] = useState<DecodedEntry | null>(null);
  const [noteText, setNoteText] = useState('');
  const [editorText, setEditorText] = useState('');
  const [previewMode, setPreviewMode] = useState(false);
  const [noteLoading, setNoteLoading] = useState(false);

  // Quick capture
  const [quickPath, setQuickPath] = useState('');
  const [quickText, setQuickText] = useState('');
  const [quickFile, setQuickFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [zipStatus, setZipStatus] = useState('');

  const loadFiles = useCallback(
    async (openPath?: string) => {
      await runGuarded(async () => {
        const raw = await listAllEntries(v.id);
        const decoded = (await decodeEntries(raw, cipher))
          .filter((x) => !x.entry.deleted && x.entry.kind === 'file' && !isObsidian(x.path))
          .sort((a, b) => a.path.localeCompare(b.path, 'ru'));
        setAllFiles(decoded);

        if (openPath) {
          const hit = decoded.find((n) => isMd(n.path) && n.path === openPath);
          if (hit && hit.entry.hash) {
            const bytes = await downloadBlob(tr, hit.entry.hash);
            const text = new TextDecoder().decode(bytes);
            setSelectedItem(hit);
            setNoteText(text);
            setEditorText(text);
            setMode('view');
            setPreviewMode(false);
          }
        }
      });
    },
    [cipher, tr, v.id],
  );

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  const notes = useMemo(() => (allFiles ?? []).filter((x) => isMd(x.path)), [allFiles]);

  const filesByName = useMemo(() => {
    const map = new Map<string, DecodedEntry>();
    for (const item of allFiles ?? []) {
      map.set(item.path.toLowerCase(), item);
      const base = item.path.slice(item.path.lastIndexOf('/') + 1).toLowerCase();
      if (!map.has(base)) map.set(base, item);
    }
    return map;
  }, [allFiles]);

  const filteredNotes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return notes.filter((n) => !q || n.path.toLowerCase().includes(q));
  }, [notes, query]);

  const openNote = useCallback(
    async (item: DecodedEntry) => {
      if (!item.entry.hash) return;
      setSelectedItem(item);
      setMode('view');
      setPreviewMode(false);
      setNoteLoading(true);
      await runGuarded(async () => {
        const bytes = await downloadBlob(tr, item.entry.hash!);
        const text = new TextDecoder().decode(bytes);
        setNoteText(text);
        setEditorText(text);
      });
      setNoteLoading(false);
    },
    [tr],
  );

  const resolveEmbed = useCallback(
    async (target: string) => {
      const norm = target.toLowerCase();
      const base = norm.slice(norm.lastIndexOf('/') + 1);
      const hit = filesByName.get(norm) ?? filesByName.get(base);
      if (!hit?.entry.hash) return null;
      const ext = hit.path.slice(hit.path.lastIndexOf('.') + 1).toLowerCase();
      const mime = MIME_BY_EXT[ext];
      if (!mime) return null;
      const data = await downloadBlob(tr, hit.entry.hash);
      return URL.createObjectURL(
        new Blob(
          [data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer],
          { type: mime },
        ),
      );
    },
    [filesByName, tr],
  );

  const handleDeleteNote = async (item: DecodedEntry) => {
    if (
      !(await confirm({
        title: wt('notes.deleteTitle', { path: item.path }),
        body: wt('notes.deleteBody'),
        confirmLabel: wt('notes.deleteBtn'),
        danger: true,
      }))
    )
      return;
    await runGuarded(async () => {
      await vaults.commit(v.id, [{ op: 'delete', path: item.entry.path, prevSeq: item.entry.seq }]);
      toast.success(wt('notes.deletedToast', { path: item.path }));
      setSelectedItem(null);
      setMode('empty');
      await loadFiles();
    });
  };

  const handleSaveEdit = async () => {
    if (!selectedItem || saving) return;
    await runGuarded(async () => {
      setSaving(true);
      try {
        const newBytes = new TextEncoder().encode(editorText);
        await commitPut(v, cipher, tr, selectedItem.path, newBytes, selectedItem.entry.seq);
        toast.success(wt('notes.savedToast'));
        await loadFiles(selectedItem.path);
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          throw new Error(wt('notes.errConflict'));
        }
        throw e;
      } finally {
        setSaving(false);
      }
    });
  };

  const handleSaveQuick = async () => {
    if (saving) return;
    await runGuarded(async () => {
      const targetPath = normalizePath(quickPath.trim());
      if (!isMd(targetPath)) throw new Error(wt('notes.errBadExt'));
      let bodyText = quickText;
      setSaving(true);
      try {
        if (quickFile) {
          const safeName = quickFile.name
            .replace(/[^A-Za-z0-9А-Яа-яЁё._-]+/g, '-')
            .replace(/^\.+/, '');
          if (!safeName) throw new Error(wt('notes.errBadImg'));
          const imgPath = `Inbox/attachments/${stampNow().replace(' ', '_')}-${safeName}`;
          const existingImg = (allFiles ?? []).find(
            (x) => x.path.toLowerCase() === imgPath.toLowerCase(),
          );
          const buf = new Uint8Array(await quickFile.arrayBuffer());
          await commitPut(v, cipher, tr, imgPath, buf, existingImg?.entry.seq ?? null);
          bodyText = bodyText ? `${bodyText.trimEnd()}\n\n![[${imgPath}]]\n` : `![[${imgPath}]]\n`;
        }
        if (!bodyText.trim()) throw new Error(wt('notes.errEmpty'));
        const existing = (allFiles ?? []).find(
          (x) => x.path.toLowerCase() === targetPath.toLowerCase(),
        );
        const savedPath = existing?.path ?? targetPath;
        await commitPut(
          v,
          cipher,
          tr,
          savedPath,
          new TextEncoder().encode(bodyText),
          existing?.entry.seq ?? null,
        );
        toast.success(wt('notes.savedToast'));
        await loadFiles(savedPath);
      } finally {
        setSaving(false);
      }
    });
  };

  const handleExportZip = async () => {
    const items = allFiles ?? [];
    await runGuarded(async () => {
      const zipEntries: ZipEntryInput[] = [];
      let done = 0;
      for (const it of items) {
        if (!it.entry.hash) continue;
        done++;
        setZipStatus(wt('notes.exportProgress', { done, total: items.length }));
        const data = await downloadBlob(tr, it.entry.hash);
        zipEntries.push({ path: it.path, data, mtime: it.entry.mtime });
      }
      const archive = buildZip(zipEntries);
      const url = URL.createObjectURL(
        new Blob(
          [
            archive.buffer.slice(
              archive.byteOffset,
              archive.byteOffset + archive.byteLength,
            ) as ArrayBuffer,
          ],
          { type: 'application/zip' },
        ),
      );
      const a = document.createElement('a');
      a.href = url;
      a.download = `${v.name.replace(/[^\wА-Яа-яЁё-]+/g, '_') || 'vault'}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      const msg = wt('notes.exportDone', { count: zipEntries.length });
      setZipStatus(msg);
      toast.success(msg);
    });
  };

  const hasActiveDetail = mode !== 'empty';

  return (
    <div>
      <PageHeader
        title={wt('tabs.notes')}
        subtitle={wt('notes.subtitle')}
        actions={
          <>
            {zipStatus ? <span className="text-muted text-xs">{zipStatus}</span> : null}
            <Button variant="secondary" size="sm" onPress={() => void handleExportZip()}>
              <Download className="size-4" />
              {wt('notes.exportZip')}
            </Button>
            {canWrite ? (
              <Button
                variant="primary"
                size="sm"
                onPress={() => {
                  setSelectedItem(null);
                  setQuickPath(`Inbox/${stampNow()}.md`);
                  setQuickText('');
                  setQuickFile(null);
                  setMode('quick');
                }}
              >
                <Plus className="size-4" />
                {wt('notes.quickBtn')}
              </Button>
            ) : null}
          </>
        }
      />

      {allFiles === null ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
          {/* Left note list */}
          <aside
            className={`flex flex-col gap-2.5 ${hasActiveDetail ? 'hidden lg:flex' : 'flex'}`}
          >
            <SearchField value={query} onChange={setQuery} fullWidth>
              <Label className="sr-only">{wt('common.search')}</Label>
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input
                  placeholder={wt('notes.filterPh')}
                  data-search-input="true"
                />
                <SearchField.ClearButton />
              </SearchField.Group>
            </SearchField>

            <Card className="border border-border max-h-[68dvh] overflow-y-auto">
              {filteredNotes.length === 0 ? (
                <EmptyBox
                  icon={<FileText className="size-5" />}
                  title={wt('notes.empty')}
                  description={
                    query
                      ? wt('vaults.filteredEmptyDesc')
                      : wt(canWrite ? 'notes.pick' : 'notes.pickReadOnly')
                  }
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
                  {filteredNotes.slice(0, 400).map((it) => {
                    const active = selectedItem?.path === it.path && mode !== 'quick';
                    return (
                      <button
                        key={it.path}
                        type="button"
                        onClick={() => void openNote(it)}
                        className={`flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm transition-colors ${
                          active
                            ? 'bg-accent/12 text-accent font-medium'
                            : 'hover:bg-surface-secondary text-foreground'
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{it.path}</span>
                        <span className="text-muted tabular-nums shrink-0 text-xs">
                          {fmtBytes(it.entry.size)}
                        </span>
                      </button>
                    );
                  })}
                  {filteredNotes.length > 400 ? (
                    <div className="text-muted px-3.5 py-2.5 text-xs">
                      {`400 / ${filteredNotes.length}`}
                    </div>
                  ) : null}
                </div>
              )}
            </Card>
          </aside>

          {/* Right detail pane */}
          <Card
            className={`border border-border min-w-0 ${
              hasActiveDetail ? 'flex' : 'hidden lg:flex'
            }`}
          >
            <Card.Content className="p-5 sm:p-6">
              {mode === 'empty' ? (
                <EmptyBox
                  icon={<FileText className="size-6" />}
                  title={wt('tabs.notes')}
                  description={wt(canWrite ? 'notes.pick' : 'notes.pickReadOnly')}
                />
              ) : null}

              {mode === 'view' && selectedItem ? (
                <div className="space-y-4">
                  <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="lg:hidden"
                        onPress={() => {
                          setSelectedItem(null);
                          setMode('empty');
                        }}
                      >
                        <ArrowLeft className="size-4" />
                        {wt('notes.backToList')}
                      </Button>
                      <h2 className="text-foreground truncate text-base font-semibold">
                        {selectedItem.path}
                      </h2>
                    </div>
                    {canWrite ? (
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="primary"
                          onPress={() => {
                            setEditorText(noteText);
                            setPreviewMode(false);
                            setMode('edit');
                          }}
                        >
                          <Pencil className="size-3.5" />
                          {wt('notes.edit')}
                        </Button>
                        <Button
                          size="sm"
                          variant="danger-soft"
                          onPress={() => void handleDeleteNote(selectedItem)}
                        >
                          <Trash2 className="size-3.5" />
                          {wt('common.delete')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  {noteLoading ? (
                    <div className="flex justify-center py-10">
                      <Spinner />
                    </div>
                  ) : (
                    <MarkdownView
                      source={noteText}
                      onWikilink={(target) => {
                        const norm = target.toLowerCase().endsWith('.md')
                          ? target.toLowerCase()
                          : `${target.toLowerCase()}.md`;
                        const hit = filesByName.get(norm) ?? filesByName.get(target.toLowerCase());
                        if (hit && isMd(hit.path)) void openNote(hit);
                      }}
                      resolveEmbed={resolveEmbed}
                    />
                  )}
                </div>
              ) : null}

              {mode === 'edit' && selectedItem ? (
                <div className="space-y-4">
                  <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="lg:hidden"
                        onPress={() => {
                          setSelectedItem(null);
                          setMode('empty');
                        }}
                      >
                        <ArrowLeft className="size-4" />
                        {wt('notes.backToList')}
                      </Button>
                      <h2 className="text-foreground truncate text-base font-semibold">
                        {selectedItem.path}
                      </h2>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        onPress={() => setPreviewMode((p) => !p)}
                      >
                        {previewMode ? (
                          <Pencil className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                        {wt(previewMode ? 'notes.edit' : 'notes.preview')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        isDisabled={saving}
                        onPress={() => void handleSaveEdit()}
                      >
                        <Check className="size-3.5" />
                        {wt('common.save')}
                      </Button>
                      <Button size="sm" variant="tertiary" onPress={() => setMode('view')}>
                        {wt('common.cancel')}
                      </Button>
                    </div>
                  </div>
                  {previewMode ? (
                    <MarkdownView source={editorText} resolveEmbed={resolveEmbed} />
                  ) : (
                    <TextField value={editorText} onChange={setEditorText} fullWidth>
                      <Label className="sr-only">{selectedItem.path}</Label>
                      <TextArea
                        rows={18}
                        fullWidth
                        className="font-mono text-sm leading-relaxed"
                      />
                    </TextField>
                  )}
                </div>
              ) : null}

              {mode === 'quick' ? (
                <div className="space-y-4">
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="lg:hidden"
                      onPress={() => setMode('empty')}
                    >
                      <ArrowLeft className="size-4" />
                      {wt('notes.backToList')}
                    </Button>
                    <h2 className="text-foreground text-base font-semibold">
                      {wt('notes.quickTitle')}
                    </h2>
                  </div>

                  <TextField value={quickPath} onChange={setQuickPath} isRequired fullWidth>
                    <Label>{wt('notes.pathLabel')}</Label>
                    <Input fullWidth />
                  </TextField>

                  <TextField value={quickText} onChange={setQuickText} fullWidth>
                    <Label className="sr-only">{wt('notes.textPh')}</Label>
                    <TextArea
                      rows={10}
                      fullWidth
                      placeholder={wt('notes.textPh')}
                      className="font-mono text-sm leading-relaxed"
                    />
                  </TextField>

                  <div className="space-y-1.5">
                    <label className="text-foreground text-sm font-medium">
                      {`${wt('notes.photoLabel')} (${wt('common.optional')})`}
                    </label>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => setQuickFile(e.target.files?.[0] ?? null)}
                      className="text-muted block w-full text-sm file:mr-3 file:rounded-lg file:border file:border-border file:bg-[var(--surface-secondary)] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground"
                    />
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <Button
                      variant="primary"
                      isDisabled={saving}
                      onPress={() => void handleSaveQuick()}
                    >
                      <Check className="size-4" />
                      {wt('notes.saveNote')}
                    </Button>
                    <Button variant="tertiary" onPress={() => setMode('empty')}>
                      {wt('common.cancel')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </Card.Content>
          </Card>
        </div>
      )}
    </div>
  );
}
