import { EmptyState } from '@heroui/react';
import type { ReactNode } from 'react';

export interface EmptyBoxProps {
  icon: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}

export function EmptyBox({ icon, title, description, action }: EmptyBoxProps) {
  return (
    <EmptyState className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <div className="bg-surface-secondary text-muted flex size-12 items-center justify-center rounded-2xl border border-border">
        {icon}
      </div>
      <div className="max-w-md space-y-1">
        <h3 className="text-foreground text-base font-semibold">{title}</h3>
        {description ? <p className="text-muted text-sm leading-relaxed">{description}</p> : null}
      </div>
      {action ? <div className="pt-1">{action}</div> : null}
    </EmptyState>
  );
}
