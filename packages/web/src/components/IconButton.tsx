import { Button, Kbd, Tooltip, type ButtonProps } from '@heroui/react';
import type { ReactNode } from 'react';

export interface IconButtonProps extends Omit<ButtonProps, 'isIconOnly' | 'aria-label'> {
  label: string;
  shortcut?: string;
  children: ReactNode;
}

export function IconButton({
  label,
  shortcut,
  children,
  variant = 'tertiary',
  size = 'sm',
  ...props
}: IconButtonProps) {
  return (
    <Tooltip delay={300}>
      <Button isIconOnly size={size} variant={variant} aria-label={label} {...props}>
        {children}
      </Button>
      <Tooltip.Content className="flex items-center gap-1.5 text-xs">
        <span>{label}</span>
        {shortcut ? <Kbd>{shortcut}</Kbd> : null}
      </Tooltip.Content>
    </Tooltip>
  );
}
