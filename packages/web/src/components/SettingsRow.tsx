import type { ReactNode } from 'react';

export interface SettingsRowProps {
  label: string;
  description?: string;
  children: ReactNode;
}

export function SettingsRow({ label, description, children }: SettingsRowProps) {
  return (
    <div className="grid grid-cols-1 gap-3 py-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] md:gap-10">
      <div className="flex flex-col gap-1">
        <span className="text-foreground text-sm font-medium">{label}</span>
        {description ? <p className="text-muted text-xs leading-relaxed">{description}</p> : null}
      </div>
      <div className="flex flex-col gap-3">{children}</div>
    </div>
  );
}
