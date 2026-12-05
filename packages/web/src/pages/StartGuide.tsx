import { GUIDE_PLUGIN_URL, PROJECT_REPO, type VaultInfo } from '@sync-cmd/protocol';
import { Card } from '@heroui/react';
import { CheckCircle2, Circle, ExternalLink } from 'lucide-react';
import { CopyButton } from '../components/CopyButton.js';
import { wt } from '../i18n.js';

export function StartGuide({ vaultsList }: { vaultsList: VaultInfo[] }) {
  if (vaultsList.some((v) => (v.deviceCount ?? 0) > 0)) {
    return (
      <div className="mb-3">
        <a
          href={GUIDE_PLUGIN_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-muted hover:text-accent inline-flex items-center gap-1.5 text-xs transition-colors"
        >
          <span>{wt('start.moreDevices')}</span>
          <ExternalLink className="size-3.5" />
        </a>
      </div>
    );
  }

  const hasVault = vaultsList.length > 0;

  return (
    <Card className="mb-5 border border-border">
      <Card.Header>
        <Card.Title className="text-base font-semibold">{wt('start.title')}</Card.Title>
      </Card.Header>
      <Card.Content className="space-y-3 text-sm">
        <div
          className={`flex items-center gap-2 ${
            hasVault ? 'text-success font-medium' : 'text-muted'
          }`}
        >
          {hasVault ? (
            <CheckCircle2 className="size-4 shrink-0" />
          ) : (
            <Circle className="size-4 shrink-0" />
          )}
          <span>{wt(hasVault ? 'start.step1Done' : 'start.step1Todo')}</span>
        </div>

        <p className="text-foreground">{wt('start.step2')}</p>

        <div className="flex flex-wrap items-center gap-2">
          <code className="bg-surface-secondary border-border rounded-lg border px-2.5 py-1 font-mono text-xs">
            {PROJECT_REPO}
          </code>
          <CopyButton text={PROJECT_REPO} />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {[
            { title: wt('start.pc'), note: wt('start.pcNote') },
            { title: wt('start.mobile'), note: wt('start.mobileNote') },
          ].map((box) => (
            <div
              key={box.title}
              className="bg-surface-secondary border-border rounded-xl border p-3.5"
            >
              <h4 className="text-foreground mb-1.5 font-semibold">{box.title}</h4>
              <ol className="text-muted mb-2 list-decimal space-y-0.5 pl-4 text-xs">
                <li>Obsidian → Community plugins → BRAT.</li>
                <li>
                  Add beta plugin →{' '}
                  <code className="font-mono text-foreground">{PROJECT_REPO}</code>
                </li>
                <li>Enable Sync.CMD.</li>
              </ol>
              <p className="text-muted text-xs">{box.note}</p>
            </div>
          ))}
        </div>

        <p className="text-muted text-xs leading-relaxed">{wt('start.step3')}</p>

        <div>
          <a
            href={GUIDE_PLUGIN_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent inline-flex items-center gap-1.5 text-sm font-medium hover:underline"
          >
            <span>{wt('start.guideLink')}</span>
            <ExternalLink className="size-3.5" />
          </a>
        </div>
      </Card.Content>
    </Card>
  );
}
