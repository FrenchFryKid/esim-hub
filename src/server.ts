import { config } from './config';
import { createDeps } from './deps';
import { buildApp } from './http/app';
import { startWorker } from './jobs/worker';

async function main() {
  const deps = createDeps();
  const app = buildApp(deps);
  const stop = startWorker(deps);
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`eSIM hub on http://localhost:${config.port} (integrations: ${config.integrationMode})`);
  const shutdown = async () => {
    stop();
    await app.close();
    await deps.db.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
