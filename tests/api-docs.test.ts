import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp, registeredRoutes } from '../src/http/app';
import { makeDeps } from './helpers';

describe('API docs in the admin UI', () => {
  it('documents exactly the routes the server registers', async () => {
    const app = buildApp(makeDeps());
    await app.ready();
    const registered = registeredRoutes(app).map((r) => `${r.method} ${r.url}`);
    await app.close();

    const html = readFileSync('public/index.html', 'utf8');
    const documented = [...html.matchAll(/method: '(\w+)', path: '([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`);

    expect(registered.length).toBeGreaterThan(20);
    expect(registered.filter((r) => !documented.includes(r))).toEqual([]); // every route has docs
    expect(documented.filter((d) => !registered.includes(d))).toEqual([]); // no docs for a route that does not exist
  });
});
