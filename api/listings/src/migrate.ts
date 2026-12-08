import { migrate } from '../../lib/migrate.ts';
await migrate('listings', new URL('../migrations/', import.meta.url));
