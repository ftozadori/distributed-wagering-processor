import { InvalidInputError } from './errors';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidInputError(`${field} é obrigatório`);
  }
  if (value.length > 200) {
    throw new InvalidInputError(`${field} excede 200 caracteres`);
  }
  return value;
}

export function requireUuid(value: unknown, field: string): string {
  const text = requireText(value, field);
  if (!UUID_PATTERN.test(text)) {
    throw new InvalidInputError(`${field} deve ser um UUID`);
  }
  return text.toLowerCase();
}
