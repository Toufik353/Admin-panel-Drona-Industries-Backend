import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';
import { migrate } from './migrate.js';

const ran = await migrate();
if (ran.length) console.log(`[db] applied migrations: ${ran.join(', ')}`);

const server = createApp().listen(config.port, () => {
  console.log(`[api] listening on http://localhost:${config.port} (${config.env})`);
  // One-off: on a host without shell access, setting SEED_SAMPLE_ON_START=1 loads the sample
  // dealers after start-up. It does nothing once any dealer exists. Remove the variable afterwards.
  if (process.env.SEED_SAMPLE_ON_START === '1') {
    const script = fileURLToPath(new URL('../scripts/seed-sample.js', import.meta.url));
    spawn(process.execPath, [script], { stdio: 'inherit' });
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => pool.end().then(() => process.exit(0)));
  });
}
