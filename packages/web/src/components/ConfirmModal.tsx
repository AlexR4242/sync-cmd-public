import { AlertDialog, Button, FieldError, Input, Label, TextField } from '@heroui/react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { wt } from '../i18n.js';
import { useApp } from '../lib/appContext.js';

export function ConfirmModal() {
  const { dialog, closeDialog } = useApp();
  const [inputVal, setInputVal] = useState('');
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setInputVal('');
    setErr(null);
  }, [dialog]);

  if (!dialog) return null;

  const isPrompt = dialog.kind === 'prompt';
  const { title, body, confirmLabel, cancelLabel, danger } = dialog.opts;
  const matchValue = isPrompt ? dialog.opts.matchValue : undefined;

  const handleCancel = () => {
    if (isPrompt) dialog.resolve(null);
    else dialog.resolve(false);
    closeDialog();
  };

  const handleConfirm = () => {
    if (isPrompt) {
      if (matchValue !== undefined && inputVal !== matchValue) {
        setErr(wt('common.confirmPromptHint', { value: matchValue }));
        return;
      }
      dialog.resolve(inputVal);
      closeDialog();
      return;
    }
    dialog.resolve(true);
    closeDialog();
  };

  return (
    <AlertDialog
      isOpen
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
    >
      <AlertDialog.Backdrop isDismissable={false} isKeyboardDismissDisabled={false} variant="blur">
        <AlertDialog.Container placement="center" size="sm">
          <AlertDialog.Dialog>
            <AlertDialog.Header>
              <AlertDialog.Icon status={danger ? 'danger' : 'warning'}>
                {danger ? <ShieldAlert className="size-5" /> : <AlertTriangle className="size-5" />}
              </AlertDialog.Icon>
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className="space-y-4">
              <p className="text-muted text-sm leading-relaxed">{body}</p>
              {isPrompt ? (
                <TextField
                  value={inputVal}
                  onChange={(v) => {
                    setInputVal(v);
                    if (err) setErr(null);
                  }}
                  isInvalid={Boolean(err)}
                  fullWidth
                >
                  <Label>
                    {matchValue
                      ? wt('common.confirmPromptHint', { value: matchValue })
                      : confirmLabel}
                  </Label>
                  <Input
                    fullWidth
                    autoFocus
                    autoComplete="off"
                    placeholder={dialog.opts.placeholder ?? matchValue ?? ''}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirm();
                      }
                    }}
                  />
                  {err ? <FieldError>{err}</FieldError> : null}
                </TextField>
              ) : null}
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="tertiary" autoFocus={!isPrompt} onPress={handleCancel}>
                {cancelLabel ?? wt('common.cancel')}
              </Button>
              <Button variant={danger ? 'danger' : 'primary'} onPress={handleConfirm}>
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
