const TRANSIENT_SQLSTATES = new Set([
  '40001',
  '40P01',
  '55P03',
  '57P01', 
  '57P02', 
  '57P03', 
  '53300', 
]);

const TRANSIENT_NODE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']);

export function isTransientInfrastructureError(error: unknown): boolean {
  const e = error as { code?: string; name?: string; message?: string };
  if (!e) return false;
  if (typeof e.code === 'string') {
    if (TRANSIENT_SQLSTATES.has(e.code) || e.code.startsWith('08')) return true; // 08xxx = falha de conexão
    if (TRANSIENT_NODE_CODES.has(e.code)) return true;
  }
  if (e.name === 'ConnectionException') return true;
  return /timeout|Connection terminated|connect ECONNREFUSED/i.test(e.message ?? '');
}
