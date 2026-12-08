import { migrate } from '../../lib/migrate.ts';
await migrate('accounts', new URL('../migrations/', import.meta.url));
