/**
 * FILE: test/runner.test.js
 * PURPOSE: Verify buildKafkaOptions cloning of a frozen config, consumer and producer wiring, topic routing,
 * bad-JSON tolerance and the single batched alert send keyed by recipient_id.
 * CONNECTS TO: src/messaging/KafkaStreamRunner.js (buildKafkaOptions, KafkaStreamRunner), kafkajs (Partitioners)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Partitioners } from 'kafkajs';
import { buildKafkaOptions, KafkaStreamRunner } from '../src/messaging/KafkaStreamRunner.js';

const P = 'tp';
const TOPIC_TELEMETRY = `${P}.ambulance-telemetry`;
const TOPIC_ROAD_USERS = `${P}.road-users-state`;
const TOPIC_JUNCTIONS = `${P}.junction-state`;
const TOPIC_ALERTS = `${P}.routed-alerts`;

/**
 * Recursively freezes an object graph so any write in strict mode throws.
 * @template T
 * @param {T} obj
 * @returns {T}
 */
function deepFreeze(obj) {
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') deepFreeze(value);
  }
  return Object.freeze(obj);
}

/**
 * Builds a deeply frozen config shaped like loadConfig output.
 * @param {false | object} ssl
 * @returns {object}
 */
function makeConfig(ssl = { rejectUnauthorized: true }) {
  return deepFreeze({
    teamPrefix: P,
    port: 8080,
    kafka: {
      brokers: ['b1:9093', 'b2:9093'],
      ssl,
      sasl: { mechanism: 'plain', username: 'u', password: 'p' },
    },
  });
}

/**
 * Fake kafkajs client recording producer and consumer construction and calls.
 * @returns {object}
 */
function fakeKafka() {
  const producers = [];
  const consumers = [];
  return {
    producers,
    consumers,
    producer(opts) {
      const p = {
        opts,
        sent: [],
        connect: async () => {},
        disconnect: async () => {},
        send: async (args) => {
          p.sent.push(args);
        },
      };
      producers.push(p);
      return p;
    },
    consumer(opts) {
      const c = {
        opts,
        subscribed: [],
        eachMessage: null,
        connect: async () => {},
        disconnect: async () => {},
        subscribe: async (args) => {
          c.subscribed.push(args);
        },
        run: async ({ eachMessage }) => {
          c.eachMessage = eachMessage;
        },
      };
      consumers.push(c);
      return c;
    },
  };
}

/**
 * Fake processor recording handler calls. onTelemetry runs after recording, for emitting alerts.
 * @param {(t: object) => void} [onTelemetry]
 * @returns {object}
 */
function fakeProcessor(onTelemetry = () => {}) {
  const calls = { telemetry: [], roadUser: [], junction: [] };
  return {
    calls,
    handleTelemetry(t) {
      calls.telemetry.push(t);
      onTelemetry(t);
    },
    handleRoadUser(u) {
      calls.roadUser.push(u);
    },
    handleJunction(j) {
      calls.junction.push(j);
    },
  };
}

/**
 * Builds and connects a runner against the fakes.
 * @param {{ processor?: object, kafka?: object, config?: object, ctx?: object }} options
 * @returns {Promise<{ runner: object, kafka: object, consumer: object, producer: object }>}
 */
async function startRunner({ processor = fakeProcessor(), kafka = fakeKafka(), config = makeConfig(), ctx = {} } = {}) {
  const runner = new KafkaStreamRunner({ config, kafka, processor, outbox: [] });
  ctx.runner = runner;
  await runner.connect();
  return { runner, kafka, consumer: kafka.consumers[0], producer: kafka.producers[0] };
}

/**
 * Builds a kafkajs-style eachMessage payload.
 * @param {string} topic
 * @param {object | string} payload Objects are JSON-encoded; strings are sent verbatim.
 * @returns {object}
 */
function msg(topic, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return { topic, partition: 0, message: { value: Buffer.from(text) } };
}

describe('buildKafkaOptions', () => {
  it('returns extensible sasl, ssl and brokers from a deeply frozen config', () => {
    const config = makeConfig();
    const opts = buildKafkaOptions(config);

    assert.equal(opts.clientId, `${P}corridor-router`);
    assert.deepEqual(opts.brokers, ['b1:9093', 'b2:9093']);
    assert.equal(Object.isExtensible(opts.sasl), true);
    assert.equal(Object.isExtensible(opts.ssl), true);
    assert.equal(Object.isExtensible(opts.brokers), true);
    assert.notEqual(opts.sasl, config.kafka.sasl);
    // kafkajs writes authenticationProvider onto sasl; a frozen object would throw here in strict mode.
    opts.sasl.authenticationProvider = () => {};
    assert.equal(typeof opts.sasl.authenticationProvider, 'function');
  });

  it('passes ssl false through unchanged', () => {
    assert.equal(buildKafkaOptions(makeConfig(false)).ssl, false);
  });
});

describe('KafkaStreamRunner wiring', () => {
  it('uses the team-prefixed router consumer group', async () => {
    const { consumer } = await startRunner();
    assert.equal(consumer.opts.groupId, `${P}router-group`);
  });

  it('creates the producer with the legacy partitioner', async () => {
    const { producer } = await startRunner();
    assert.equal(producer.opts.createPartitioner, Partitioners.LegacyPartitioner);
  });

  it('routes an ambulance telemetry message to handleTelemetry', async () => {
    const processor = fakeProcessor();
    const { consumer } = await startRunner({ processor });
    const t = { ambulance_id: 'AMB-1', latitude: 0, longitude: 0, heading_deg: 0, speed_kmh: 40, emergency_active: true };
    await consumer.eachMessage(msg(TOPIC_TELEMETRY, t));
    assert.deepEqual(processor.calls.telemetry, [t]);
  });

  it('routes road-user and junction messages to their handlers', async () => {
    const processor = fakeProcessor();
    const { consumer } = await startRunner({ processor });
    const u = { user_id: 'U-1', segment_id: 'SEG-01', latitude: 0, longitude: 0, speed_kmh: 0 };
    const j = { junction_id: 'JNC-01', junction_name: 'Main St', approach_arm: 'NORTH_TO_SOUTH', latitude: 0, longitude: 0 };
    await consumer.eachMessage(msg(TOPIC_ROAD_USERS, u));
    await consumer.eachMessage(msg(TOPIC_JUNCTIONS, j));
    assert.deepEqual(processor.calls.roadUser, [u]);
    assert.deepEqual(processor.calls.junction, [j]);
  });

  it('does not throw on malformed JSON and does not call the processor or producer', async () => {
    const processor = fakeProcessor();
    const { consumer, producer } = await startRunner({ processor });
    await assert.doesNotReject(consumer.eachMessage(msg(TOPIC_TELEMETRY, '{not json')));
    assert.equal(processor.calls.telemetry.length, 0);
    assert.equal(producer.sent.length, 0);
  });

  it('sends the outbox as one batch to routed-alerts keyed by recipient_id, then empties it', async () => {
    const ctx = {};
    const alerts = [
      { alert_id: 'ALT-AMB-1-U-1', recipient_id: 'U-1', segment_id: 'SEG-01', severity: 'DIRECTIONAL_APPROACH' },
      { alert_id: 'ALT-AMB-1-JNC-01', recipient_id: 'JNC-01', segment_id: 'SEG-01', severity: 'DIRECTIONAL_APPROACH' },
    ];
    const processor = fakeProcessor(() => ctx.runner.outbox.push(...alerts));
    const { consumer, producer, runner } = await startRunner({ processor, ctx });

    await consumer.eachMessage(msg(TOPIC_TELEMETRY, { ambulance_id: 'AMB-1', emergency_active: true }));

    assert.equal(producer.sent.length, 1);
    const [batch] = producer.sent;
    assert.equal(batch.topic, TOPIC_ALERTS);
    assert.equal(batch.messages.length, 2);
    assert.deepEqual(batch.messages.map((m) => m.key), ['U-1', 'JNC-01']);
    assert.deepEqual(JSON.parse(batch.messages[1].value), alerts[1]);
    assert.equal(runner.outbox.length, 0);
  });

  it('keeps alerts queued when the send fails, so the next flush retries them without re-running the input', async () => {
    const ctx = {};
    const alert = { alert_id: 'ALT-AMB-1-U-1', recipient_id: 'U-1', segment_id: 'SEG-01', severity: 'EARLY_WARNING' };
    const processor = fakeProcessor(() => ctx.runner.outbox.push(alert));
    const kafka = fakeKafka();
    const { consumer, producer, runner } = await startRunner({ processor, kafka, ctx });
    let failNext = true;
    producer.send = async (args) => {
      if (failNext) {
        failNext = false;
        throw new Error('broker unavailable');
      }
      producer.sent.push(args);
    };

    await assert.doesNotReject(consumer.eachMessage(msg(TOPIC_TELEMETRY, { ambulance_id: 'AMB-1', emergency_active: true })));
    assert.equal(runner.outbox.length, 1);
    assert.equal(processor.calls.telemetry.length, 1);

    await consumer.eachMessage(msg(TOPIC_ROAD_USERS, { user_id: 'U-2', segment_id: 'SEG-01' }));
    assert.equal(processor.calls.telemetry.length, 1);
    assert.equal(producer.sent.length, 1);
    assert.equal(producer.sent[0].messages.length, 1);
    assert.equal(runner.outbox.length, 0);
  });
});
