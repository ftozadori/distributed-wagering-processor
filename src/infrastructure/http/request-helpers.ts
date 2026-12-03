import { InvalidInputError } from '../../application/errors';

export function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InvalidInputError('o corpo deve ser um objeto JSON');
  }
  return body as Record<string, unknown>;
}

export function encodeCursor(seq: string): string {
  return Buffer.from(JSON.stringify({ s: seq })).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  try {
    const { s } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { s?: unknown };
    if (typeof s === 'string' && /^\d{1,19}$/.test(s)) return s;
  } catch {
  }
  throw new InvalidInputError('cursor inválido');
}

export function parseLimit(raw: string | undefined, fallback = 50, max = 200): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new InvalidInputError('limit deve ser inteiro');
  const n = Number.parseInt(raw, 10);
  if (n < 1 || n > max) throw new InvalidInputError(`limit deve estar entre 1 e ${max}`);
  return n;
}
