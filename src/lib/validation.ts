import { ValidationError } from './errors.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function assertUuid(value: string, label = 'id'): void {
  if (!isUuid(value)) {
    throw new ValidationError(`Invalid ${label}: must be a UUID`, [`${label}: expected UUID`]);
  }
}
