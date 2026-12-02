import { MikroORM } from '@mikro-orm/postgresql';
import config from './mikro-orm.config';

const command = process.argv[2];

const orm = await MikroORM.init(config);
const migrator = orm.getMigrator();

try {
  if (command === 'up') {
    const applied = await migrator.up();
    console.log('applied:', applied.map((m) => m.name));
  } else if (command === 'down') {
    const reverted = await migrator.down();
    console.log('reverted:', reverted.map((m) => m.name));
  } else {
    console.error('usage: migrate.ts <up|down>');
    process.exitCode = 1;
  }
} finally {
  await orm.close(true);
}