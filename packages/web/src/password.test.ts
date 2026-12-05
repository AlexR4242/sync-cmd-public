import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PASSWORD_ALPHABET, evaluatePassphrase, generatePassphrase, generatePassword } from './password.js';

const real = (b: Uint8Array): Uint8Array => webcrypto.getRandomValues(b);

describe('generatePassword', () => {
  it('16 знаков из алфавита без похожих символов', () => {
    for (let i = 0; i < 50; i++) {
      const p = generatePassword(real);
      expect(p).toHaveLength(16);
      for (const ch of p) expect(PASSWORD_ALPHABET).toContain(ch);
      expect(p).not.toMatch(/[0O1lI]/);
    }
  });
  it('байты выше кратного алфавиту отбрасываются', () => {
    const limit = 256 - (256 % PASSWORD_ALPHABET.length);
    let first = true;
    // Первая порция — только «лишние» байты, вторая — нули: пароль из первого символа алфавита.
    const fake = (b: Uint8Array): Uint8Array => { b.fill(first ? limit : 0); first = false; return b; };
    expect(generatePassword(fake, 4)).toBe('AAAA');
  });
});

describe('generatePassphrase & evaluatePassphrase', () => {
  it('генерирует 4 группы по 6 символов из алфавита без похожих знаков', () => {
    const p = generatePassphrase(real);
    expect(p).toMatch(/^[A-Za-z0-9]{6}-[A-Za-z0-9]{6}-[A-Za-z0-9]{6}-[A-Za-z0-9]{6}$/);
    for (const ch of p.replaceAll('-', '')) expect(PASSWORD_ALPHABET).toContain(ch);
    expect(evaluatePassphrase(p).level).toBe('strong');
  });

  it('различает слабые, средние и надёжные фразы', () => {
    expect(evaluatePassphrase('1234567').level).toBe('weak');
    expect(evaluatePassphrase('aaaaaaaaaa').level).toBe('weak');
    expect(evaluatePassphrase('Abcdef1234').level).toBe('medium');
    expect(evaluatePassphrase('MyVault!2026#Safe').level).toBe('strong');
  });
});
