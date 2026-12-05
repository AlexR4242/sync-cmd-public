import { Button, toast, type ButtonProps } from '@heroui/react';
import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { wt } from '../i18n.js';
import { copyToClipboard } from '../lib/appContext.js';

export interface CopyButtonProps extends Omit<ButtonProps, 'onPress'> {
  text: string;
  label?: string;
}

export function CopyButton({ text, label, size = 'sm', variant = 'secondary', ...props }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    void copyToClipboard(text).then((ok) => {
      if (ok) {
        setCopied(true);
        toast.success(wt('common.copied'), { timeout: 1800 });
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 2000);
      } else {
        toast.danger(wt('common.copyFailed', { text }), { timeout: 5000 });
      }
    });
  };

  return (
    <Button size={size} variant={variant} onPress={handleCopy} {...props}>
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? wt('common.copied') : (label ?? wt('common.copy'))}
    </Button>
  );
}
