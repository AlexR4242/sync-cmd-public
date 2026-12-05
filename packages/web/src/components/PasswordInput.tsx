import { Button, Description, FieldError, InputGroup, Label, TextField } from '@heroui/react';
import { Eye, EyeOff } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { wt } from '../i18n.js';

export interface PasswordInputProps {
  label?: string;
  srOnlyLabel?: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onFocus?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  placeholder?: string;
  autoComplete?: string;
  description?: string;
  error?: string | null;
  isRequired?: boolean;
  isDisabled?: boolean;
  autoFocus?: boolean;
  id?: string;
  name?: string;
}

export function PasswordInput({
  label,
  srOnlyLabel,
  value,
  onChange,
  onBlur,
  onFocus,
  onKeyDown,
  placeholder,
  autoComplete,
  description,
  error,
  isRequired,
  isDisabled,
  autoFocus,
  id,
  name,
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <TextField
      value={value}
      onChange={onChange}
      isInvalid={Boolean(error)}
      isRequired={isRequired}
      isDisabled={isDisabled}
      name={name}
      fullWidth
    >
      {label ? (
        <Label>{label}</Label>
      ) : srOnlyLabel ? (
        <Label className="sr-only">{srOnlyLabel}</Label>
      ) : null}
      <InputGroup fullWidth>
        <InputGroup.Input
          id={id}
          type={visible ? 'text' : 'password'}
          placeholder={placeholder}
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          onBlur={onBlur}
          onFocus={onFocus}
          onKeyDown={onKeyDown}
        />
        <InputGroup.Suffix className="pr-1">
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            type="button"
            aria-label={wt(visible ? 'login.hidePass' : 'login.showPass')}
            onPress={() => setVisible((v) => !v)}
          >
            {visible ? <EyeOff className="size-4 text-muted" /> : <Eye className="size-4 text-muted" />}
          </Button>
        </InputGroup.Suffix>
      </InputGroup>
      {description && !error ? <Description>{description}</Description> : null}
      {error ? <FieldError>{error}</FieldError> : null}
    </TextField>
  );
}
