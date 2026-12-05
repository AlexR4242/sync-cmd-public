import type { VaultCipher } from '@sync-cmd/engine';
import type { VaultInfo } from '@sync-cmd/protocol';
import { Button, Card, Spinner } from '@heroui/react';
import { Lock } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { cipherFor, unlock, vaults } from '../api.js';
import { PasswordInput } from '../components/PasswordInput.js';
import { wt } from '../i18n.js';
import { runGuarded, showErrorToast, useApp } from '../lib/appContext.js';
import { DevicesPage } from './DevicesPage.js';
import { McpPage } from './McpPage.js';
import { MembersPage } from './MembersPage.js';
import { NotesPage } from './NotesPage.js';
import { PublicationsPage } from './PublicationsPage.js';
import { RecoveryPage } from './RecoveryPage.js';
import { VaultSettingsPage } from './VaultSettingsPage.js';

export type VaultTab =
  | 'devices'
  | 'notes'
  | 'settings'
  | 'disk'
  | 'history'
  | 'trash'
  | 'conflicts'
  | 'publications'
  | 'mcp'
  | 'members';

export function VaultContainer({
  id,
  rawTab = 'devices',
}: {
  id: string;
  rawTab?: VaultTab;
}) {
  const { setActiveVault } = useApp();
  const [vault, setVault] = useState<VaultInfo | null>(null);
  const [cipher, setCipher] = useState<VaultCipher | null>(null);
  const [phrase, setPhrase] = useState('');
  const [touched, setTouched] = useState(false);
  const [unlocking, setUnlocking] = useState(false);

  const loadVault = useCallback(async () => {
    setVault(null);
    await runGuarded(async () => {
      const v = await vaults.get(id);
      setVault(v);
      setActiveVault(v);
      setCipher(cipherFor(v));
    });
  }, [id, setActiveVault]);

  useEffect(() => {
    setPhrase('');
    setTouched(false);
    void loadVault();
  }, [loadVault]);

  if (!vault) {
    return (
      <div className="flex justify-center py-12">
        <Spinner />
      </div>
    );
  }

  if (!cipher) {
    const phraseErr = touched && !phrase ? wt('vaults.errShortPhrase') : null;
    const handleUnlock = async (e: FormEvent) => {
      e.preventDefault();
      setTouched(true);
      if (!phrase || unlocking) return;
      setUnlocking(true);
      try {
        const ok = await runGuarded(() => unlock(vault, phrase));
        if (ok) {
          setCipher(cipherFor(vault));
          setPhrase('');
        } else if (ok === false) {
          showErrorToast(new Error(wt('vault.unlockBad')));
        }
      } finally {
        setUnlocking(false);
      }
    };

    return (
      <Card className="mx-auto mt-8 w-full max-w-md border border-border shadow-sm">
        <Card.Header className="flex flex-row items-center gap-3 pb-2">
          <div className="bg-accent/12 text-accent flex size-10 items-center justify-center rounded-xl">
            <Lock className="size-5" />
          </div>
          <div>
            <Card.Title className="text-lg font-semibold">
              {wt('vault.unlockTitle', { name: vault.name })}
            </Card.Title>
            <Card.Description>E2EE</Card.Description>
          </div>
        </Card.Header>
        <Card.Content>
          <p className="text-muted mb-4 text-sm leading-relaxed">{wt('vault.unlockDesc')}</p>
          <form onSubmit={(e) => void handleUnlock(e)} className="space-y-4">
            <PasswordInput
              label={wt('vaults.phraseLabel')}
              value={phrase}
              onChange={setPhrase}
              onBlur={() => setTouched(true)}
              placeholder={wt('vaults.phrasePh')}
              autoComplete="current-password"
              error={phraseErr}
              isRequired
              autoFocus
            />
            <div className="flex items-center gap-2">
              <Button type="submit" variant="primary" isDisabled={unlocking}>
                {unlocking ? <Spinner size="sm" color="current" /> : <Lock className="size-4" />}
                {wt('vault.unlockBtn')}
              </Button>
              <a
                href="#/vaults"
                className="text-foreground/80 hover:bg-surface-secondary inline-flex h-9 items-center rounded-xl px-3 text-sm font-medium"
              >
                {wt('common.back')}
              </a>
            </div>
          </form>
        </Card.Content>
      </Card>
    );
  }

  const tab = rawTab === 'disk' ? 'settings' : rawTab;
  const isAdmin = !vault.role || vault.role === 'admin';

  switch (tab) {
    case 'notes':
      return <NotesPage v={vault} cipher={cipher} />;
    case 'history':
      return <RecoveryPage v={vault} cipher={cipher} active="history" />;
    case 'trash':
      return <RecoveryPage v={vault} cipher={cipher} active="trash" />;
    case 'conflicts':
      return <RecoveryPage v={vault} cipher={cipher} active="conflicts" />;
    case 'publications':
      return <PublicationsPage v={vault} />;
    case 'mcp':
      return isAdmin ? <McpPage v={vault} /> : <DevicesPage v={vault} />;
    case 'members':
      return isAdmin ? <MembersPage v={vault} /> : <DevicesPage v={vault} />;
    case 'settings':
      return (
        <VaultSettingsPage
          v={vault}
          onRenamed={(nextName) => {
            const updated = { ...vault, name: nextName };
            setVault(updated);
            setActiveVault(updated);
          }}
        />
      );
    case 'devices':
    default:
      return <DevicesPage v={vault} />;
  }
}
