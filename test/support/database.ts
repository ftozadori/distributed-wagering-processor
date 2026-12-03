import { SQL } from 'bun';
import { MikroORM } from '@mikro-orm/postgresql';
import baseConfig from '../../src/infrastructure/persistence/mikro-orm.config';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet';
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet_test';

async function ensureTestDatabaseExists(): Promise<void> {
  const dbName = new URL(TEST_DATABASE_URL).pathname.slice(1);
  const admin = new SQL(ADMIN_URL);
  try {
    const found = await admin`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    if (found.length === 0) await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.close();
  }
}

export async function createTestOrm(): Promise<MikroORM> {
  await ensureTestDatabaseExists();
  const orm = await MikroORM.init({
    ...baseConfig,
    clientUrl: TEST_DATABASE_URL,
    pool: { min: 0, max: 25 },
    migrations: { ...baseConfig.migrations, silent: true },
  });
  await orm.em.execute('DROP SCHEMA IF EXISTS public CASCADE');
  await orm.em.execute('CREATE SCHEMA public');
  await orm.getMigrator().up();
  return orm;
}
