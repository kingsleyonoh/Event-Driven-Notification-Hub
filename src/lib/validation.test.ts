import { describe, it, expect } from 'vitest';
import { isUuid, assertUuid, getPgErrorCode } from './validation.js';
import { ValidationError } from './errors.js';

describe('validation helpers', () => {
  it('accepts valid UUIDs (case-insensitive)', () => {
    expect(isUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
    expect(() => assertUuid('550e8400-e29b-41d4-a716-446655440000', 'rule id')).not.toThrow();
  });

  it('rejects malformed UUIDs with ValidationError (400)', () => {
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid('')).toBe(false);
    expect(isUuid('550e8400-e29b-41d4-a716-44665544000g')).toBe(false);
    expect(() => assertUuid('not-a-uuid', 'template id')).toThrow(ValidationError);
  });

  it('extracts PostgreSQL error code from Drizzle-wrapped and direct errors', () => {
    expect(getPgErrorCode({ cause: { code: '23505' } })).toBe('23505');
    expect(getPgErrorCode({ code: '23503' })).toBe('23503');
    expect(getPgErrorCode({ code: '22000', cause: { code: '23505' } })).toBe('23505');
    expect(getPgErrorCode({ cause: { code: 123 } })).toBeUndefined();
    expect(getPgErrorCode(new Error('plain error'))).toBeUndefined();
    expect(getPgErrorCode(null)).toBeUndefined();
    expect(getPgErrorCode('23505')).toBeUndefined();
  });
});
