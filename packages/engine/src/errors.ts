/** Сетевая ошибка (нет связи, таймаут) — в отличие от ответа сервера с кодом. */
export class NetworkError extends Error {
  constructor(message = 'network error') {
    super(message);
    this.name = 'NetworkError';
  }
}

/** Ошибка передачи с классификацией для планировщика: quota — ждать, unauthorized — стоп, missing — ресинк. */
export class TransferError extends Error {
  constructor(public readonly code: 'quota' | 'unauthorized' | 'missing' | 'server', message: string) {
    super(message);
    this.name = 'TransferError';
  }
}
