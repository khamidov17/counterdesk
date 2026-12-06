// Usage: node scripts/db.mjs migrate | seed | ensure
//   ensure  starts the compose Postgres if DATABASE_URL is not set, waits for it, migrates and seeds.
import { spawnSync } from 'node:child_process';
import { adminUrl, migrate, seedDemo } from '../src/db-admin.ts';

const command = process.argv[2];
if (command === 'ensure' && !process.env.DATABASE_ADMIN_URL) {
  const up = spawnSync('docker', ['compose', 'up', '-d', '--wait', 'postgres'], { stdio: 'inherit' });
  if (up.status !== 0) {
    console.error(
      'Could not start Postgres with Docker Compose. Start one yourself and set DATABASE_ADMIN_URL.',
    );
    process.exit(1);
  }
}
if (command === 'migrate' || command === 'ensure') {
  const applied = await migrate(adminUrl());
  console.log(applied.length ? 'Applied ' + applied.join(', ') : 'Schema is up to date');
}
if (command === 'seed' || command === 'ensure') {
  await seedDemo(adminUrl());
  console.log('Demo tenants seeded');
}
if (!['migrate', 'seed', 'ensure'].includes(command)) {
  console.error('Usage: node scripts/db.mjs migrate | seed | ensure');
  process.exit(2);
}
