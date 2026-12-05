import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from './version.js';

describe('protocol version', () => {
  it('равна 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });
});
