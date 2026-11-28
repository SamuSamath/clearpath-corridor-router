/**
 * FILE: test/health.test.js
 * PURPOSE: Verify GET /health returns the live store snapshot over HTTP, unknown routes return 404, and handler failures return a generic 500 that logs only the message.
 * CONNECTS TO: src/api/HealthServer.js, src/state/CorridorStateStore.js
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHealthApp } from '../src/api/HealthServer.js';
import { CorridorStateStore } from '../src/state/CorridorStateStore.js';

const SNAPSHOT_KEYS = [
  'ambulance_id',
  'emergency_active',
  'roadUsers',
  'junctions',
  'activeAlerts',
  'corridorMatched',
  'offRouteDropped',
  'smsDeduplicated',
  'processedEvents',
];

/**
 * Starts the app on an ephemeral port.
 * @param {import('express').Express} app
 * @returns {Promise<{ server: import('node:http').Server, base: string }>}
 */
async function startServer(app) {
  const server = app.listen(0);
  await once(server, 'listening');
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/**
 * Closes a server and waits for it to stop accepting connections.
 * @param {import('node:http').Server} server
 * @returns {Promise<void>}
 */
function stopServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe('GET /health', () => {
  let store;
  let server;
  let base;

  before(async () => {
    store = new CorridorStateStore();
    ({ server, base } = await startServer(createHealthApp(store)));
  });

  after(() => stopServer(server));

  it('returns 200 JSON with exactly the snapshot keys', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), [...SNAPSHOT_KEYS].sort());
  });

  it('reflects live store state, not a cached copy', async () => {
    store.recordCorridorMatch();
    const body = await (await fetch(`${base}/health`)).json();
    assert.equal(body.corridorMatched, 1);
    assert.deepEqual(body, JSON.parse(JSON.stringify(store.snapshot())));
  });

  it('returns 404 for an unknown route', async () => {
    const res = await fetch(`${base}/no-such-route`);
    assert.equal(res.status, 404);
  });
});

describe('GET /health failure handling', () => {
  it('returns a generic 500 and logs only the error message', async () => {
    const failingStore = {
      snapshot() {
        throw new Error('boom');
      },
    };
    const { server, base } = await startServer(createHealthApp(failingStore));
    const logSpy = mock.method(console, 'error', () => {});
    try {
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'internal error' });
      assert.equal(logSpy.mock.calls.length, 1);
      const loggedArgs = logSpy.mock.calls[0].arguments;
      assert.ok(loggedArgs.every((arg) => !(arg instanceof Error)), 'error object must not be logged');
      assert.ok(loggedArgs.includes('boom'));
    } finally {
      mock.restoreAll();
      await stopServer(server);
    }
  });
});
