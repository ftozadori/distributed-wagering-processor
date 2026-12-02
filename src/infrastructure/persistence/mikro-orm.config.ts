import { defineConfig } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations'

export default defineConfig({
  clientUrl: process.env.DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet',

  entities: [],
  discovery: { warnWhenNoEntities: false },

  preferTs: true,

  extensions: [Migrator],
  migrations: {
    path: './migrations',            
    glob: '!(*.d).{js,ts}',          
    tableName: 'mikro_orm_migrations', 
    transactional: true,             
    allOrNothing: true,     
    snapshot: false,        
  },
});