import { migrate } from './migrate.js';
const url = process.env.DATABASE_URL_OWNER;
if (!url) { console.error('DATABASE_URL_OWNER is required'); process.exit(1); }
migrate(url).then((a) => { console.log(a.length ? `${a.length} migration(s) applied` : 'up to date'); })
  .catch((e) => { console.error(e.message); process.exit(1); });
