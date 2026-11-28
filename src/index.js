import 'dotenv/config';

/**
 * FILE: src/index.js
 * PURPOSE: Composition root. Wires config, state, policy, processor, Kafka runner and the
 *          health API, and shuts everything down on SIGINT/SIGTERM.
 * CONNECTS TO: src/config/env.js, src/state/CorridorStateStore.js, src/domain/AlertPolicy.js,
 *              src/services/RoutingProcessor.js, src/messaging/KafkaStreamRunner.js,
 *              src/api/HealthServer.js
 */
import { loadConfig } from './config/env.js';
import { AlertPolicy } from './domain/AlertPolicy.js';
import { CorridorStateStore } from './state/CorridorStateStore.js';
import { RoutingProcessor } from './services/RoutingProcessor.js';
import { KafkaStreamRunner } from './messaging/KafkaStreamRunner.js';
import { createHealthApp } from './api/HealthServer.js';

const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM'];

/**
 * Registers graceful shutdown for SIGINT/SIGTERM. Stops accepting HTTP traffic, disconnects
 * Kafka, then exits 0. A second signal while shutting down is ignored.
 * @param {import('node:http').Server} server
 * @param {KafkaStreamRunner} runner
 * @returns {void}
 */
function registerShutdown(server, runner) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[router] ${signal} received, shutting down`);
    server.close();
    await runner.disconnect();
    process.exit(0);
  };
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => {
      shutdown(signal).catch((err) => {
        console.error('[router] shutdown error:', err.message);
        process.exit(1);
      });
    });
  }
}

/**
 * Starts the router: loads config, connects Kafka, and serves the health API.
 * @returns {Promise<void>}
 */
async function main() {
  const config = loadConfig();
  const store = new CorridorStateStore();
  const policy = new AlertPolicy();
  const outbox = [];
  const processor = new RoutingProcessor({ store, policy, emitAlert: (alert) => outbox.push(alert) });
  const runner = new KafkaStreamRunner({ config, processor, outbox });

  await runner.connect();
  const server = createHealthApp(store).listen(config.port, () => {
    console.log(`[router] health API listening on :${config.port}`);
  });
  registerShutdown(server, runner);
}

main().catch((err) => {
  console.error('[router] fatal:', err.message);
  process.exit(1);
});
