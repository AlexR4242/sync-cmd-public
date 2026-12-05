import { lineDiff } from '@sync-cmd/engine';
import { wt } from '../i18n.js';

export interface DiffViewProps {
  before: string;
  after: string;
}

export function DiffView({ before, after }: DiffViewProps) {
  const lines = lineDiff(before, after, 3);
  if (lines.length === 0) {
    return <p className="text-muted text-sm">{wt('history.diffSame')}</p>;
  }
  return (
    <div className="diff">
      {lines.map((l, idx) => {
        if (l.kind === 'skip') {
          return (
            <div key={idx} className="diff-line skip">
              {`… ${l.skipped ?? 0} …`}
            </div>
          );
        }
        const cls = l.kind === 'add' ? 'diff-line add' : l.kind === 'del' ? 'diff-line del' : 'diff-line';
        const prefix = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ';
        const ln = l.kind === 'add' ? (l.newLine ?? '') : (l.oldLine ?? '');
        return (
          <div key={idx} className={cls}>
            <span className="diff-gutter">{`${ln} ${prefix}`}</span>
            <span className="diff-text">{l.text}</span>
          </div>
        );
      })}
    </div>
  );
}
