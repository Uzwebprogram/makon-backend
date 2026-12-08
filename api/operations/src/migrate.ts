import { migrate } from '../../lib/migrate.ts';
await migrate('operations', new URL('../migrations/', import.meta.url));
