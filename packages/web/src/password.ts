/** Без похожих символов (0/O, 1/l/I): пароль переписывают с экрана. */
export const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** Случайный пароль панели; random — getRandomValues браузера (в тестах — подмена). */
export function generatePassword(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b), length = 16): string {
  const out: string[] = [];
  // Отбрасываем байты выше кратного длине алфавита — иначе первые символы выпадали бы чаще.
  const limit = 256 - (256 % PASSWORD_ALPHABET.length);
  while (out.length < length) {
    for (const b of random(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out.push(PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]!);
    }
  }
  return out.join('');
}

/** Сгенерированная парольная фраза E2EE: 24 символа группами по 6 через дефис (удобно читать и хранить). */
export function generatePassphrase(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const raw = generatePassword(random, 24);
  return `${raw.slice(0, 6)}-${raw.slice(6, 12)}-${raw.slice(12, 18)}-${raw.slice(18, 24)}`;
}

export interface PassphraseStrength {
  level: 'weak' | 'medium' | 'strong';
  hint: string;
}

/** Оценка стойкости парольной фразы для подсказки в UI. */
export function evaluatePassphrase(phrase: string): PassphraseStrength {
  if (phrase.length < 8) {
    return { level: 'weak', hint: 'Слишком короткая: нужно не меньше 8 символов' };
  }
  const classes = [/[a-zа-яё]/, /[A-ZА-ЯЁ]/, /\d/, /[^A-Za-zА-Яа-яЁё\d\s]/].filter((re) => re.test(phrase)).length;
  const unique = new Set(phrase).size;
  if (unique <= 4) {
    return { level: 'weak', hint: 'Слабая: слишком много повторяющихся символов' };
  }
  if (phrase.length >= 14 && (classes >= 3 || (classes >= 2 && phrase.length >= 20))) {
    return { level: 'strong', hint: 'Надёжная фраза' };
  }
  if (phrase.length >= 10 && classes >= 2) {
    return { level: 'medium', hint: 'Средняя: лучше длиннее (от 14 символов) или с разными символами' };
  }
  return { level: 'weak', hint: 'Слабая: увеличьте длину и добавьте цифры или знаки' };
}
