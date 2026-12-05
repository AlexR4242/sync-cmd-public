import { Pencil } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { showErrorToast } from '../lib/appContext.js';

export interface InlineEditProps {
  value: string;
  ariaLabel: string;
  onSave: (next: string) => Promise<void>;
}

export function InlineEdit({ value, ariaLabel, onSave }: InlineEditProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const commit = async (shouldSave: boolean) => {
    if (!editing || saving) return;
    const next = draft.trim();
    if (shouldSave && next && next !== value) {
      setSaving(true);
      try {
        await onSave(next);
      } catch (e) {
        showErrorToast(e);
        setDraft(value);
      } finally {
        setSaving(false);
        setEditing(false);
        setTimeout(() => buttonRef.current?.focus(), 0);
      }
      return;
    }
    setDraft(value);
    setEditing(false);
    setTimeout(() => buttonRef.current?.focus(), 0);
  };

  return (
    <div className="inline-edit-grid">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => {
          setDraft(value);
          setEditing(true);
        }}
        className={`border-border bg-surface-secondary hover:bg-surface-tertiary flex min-h-9 items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-left text-sm font-medium transition-colors ${
          editing ? 'invisible pointer-events-none' : ''
        }`}
        aria-hidden={editing}
        tabIndex={editing ? -1 : 0}
      >
        <span className="truncate">{value}</span>
        <Pencil className="text-muted size-3.5 shrink-0" />
      </button>
      <input
        ref={inputRef}
        type="text"
        value={draft}
        disabled={saving}
        aria-label={ariaLabel}
        hidden={!editing}
        autoComplete="off"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void commit(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            void commit(false);
          }
        }}
        onBlur={() => {
          if (!saving) void commit(true);
        }}
        className={`border-accent bg-surface text-foreground min-h-9 w-full rounded-lg border-2 px-3 py-1.5 text-sm font-medium outline-none ${
          editing ? '' : 'hidden'
        }`}
      />
    </div>
  );
}
