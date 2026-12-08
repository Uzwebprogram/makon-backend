import { migrate } from '../../lib/migrate.ts';
await migrate('radar', new URL('../migrations/', import.meta.url));
