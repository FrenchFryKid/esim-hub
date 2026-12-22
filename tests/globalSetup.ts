import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';

/**
 * Creates the schema in the run's new, empty SQLite file (path chosen in vitest.config.ts) and
 * removes that file afterwards. No existing database is touched.
 */
export default function setup() {
  const url = process.env.DATABASE_URL!;
  execSync('npx prisma db push --skip-generate', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url } });
  return () => {
    const file = url.replace(/^file:/, '');
    for (const f of [file, `${file}-journal`]) rmSync(f, { force: true });
  };
}
