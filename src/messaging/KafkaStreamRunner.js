/**
 * FILE: src/messaging/KafkaStreamRunner.js
 * PURPOSE: Consume ambulance, road-user and junction topics, route each message to the
 *          processor, and publish any alerts the processor emitted to the alerts topic.
 * CONNECTS TO: src/config/env.js (config shape), src/services/RoutingProcessor.js (handlers),
 *              src/index.js (composition root), kafkajs
 */
import { Kafka, Partitioners } from 'kafkajs';

const PRODUCER_OPTIONS = Object.freeze({ createPartitioner: Partitioners.LegacyPartitioner });

/**
 * Builds kafkajs client options from loaded config. The clientId stays inside the team's
 * ACL prefix. Credentials are passed through and never logged.
 * @param {{ teamPrefix: string, kafka: { brokers: string[], ssl: false | object, sasl: object } }} config
 * @returns {{ clientId: string, brokers: string[], ssl: false | object, sasl: object }}
 */
export function buildKafkaOptions(config) {
  // kafkajs writes authenticationProvider onto the sasl object it receives, so it needs fresh,
  // extensible copies: the loaded config is frozen and that write would throw at connect time.
  const { brokers, ssl, sasl } = config.kafka;
  return {
    clientId: `${config.teamPrefix}corridor-router`,
    brokers: [...brokers],
    ssl: typeof ssl === 'object' && ssl !== null ? { ...ssl } : ssl,
    sasl: { ...sasl },
  };
}

/**
 * Builds the team-scoped topic names used by the router.
 * @param {string} teamPrefix
 * @returns {Readonly<{ telemetry: string, roadUsers: string, junctions: string, alerts: string }>}
 */
function buildTopics(teamPrefix) {
  return Object.freeze({
    telemetry: `${teamPrefix}.ambulance-telemetry`,
    roadUsers: `${teamPrefix}.road-users-state`,
    junctions: `${teamPrefix}.junction-state`,
    alerts: `${teamPrefix}.routed-alerts`,
  });
}

/**
 * Parses a Kafka message value as JSON, or returns null when it is not valid JSON.
 * Logs the topic only: JSON.parse error text can echo part of the payload.
 * @param {string} topic
 * @param {Buffer | null} value
 * @returns {unknown | null}
 */
function parseJson(topic, value) {
  try {
    return JSON.parse(value.toString());
  } catch {
    console.error(`[router] skipped malformed JSON from ${topic}`);
    return null;
  }
}

/**
 * Consumes the three input topics and publishes routed alerts.
 * Processing errors are logged by message only; the consumer keeps running.
 */
export class KafkaStreamRunner {
  /**
   * @param {{
   *   config: object,
   *   processor: { handleTelemetry: Function, handleRoadUser: Function, handleJunction: Function },
   *   outbox: object[],
   *   kafka?: { producer: Function, consumer: Function }
   * }} options
   *   `kafka` is optional: tests inject a fake, production builds the client from `config`.
   *   `outbox` is the array the processor's emitAlert pushes into; it is drained after each message.
   */
  constructor({ config, processor, outbox, kafka }) {
    const client = kafka ?? new Kafka(buildKafkaOptions(config));
    this.processor = processor;
    this.outbox = outbox;
    this.topics = buildTopics(config.teamPrefix);
    this.producer = client.producer(PRODUCER_OPTIONS);
    this.consumer = client.consumer({ groupId: `${config.teamPrefix}router-group` });
  }

  /**
   * Connects the producer and consumer, then starts consuming the input topics.
   * @returns {Promise<void>}
   */
  async connect() {
    await this.producer.connect();
    await this.consumer.connect();
    await this.consumer.subscribe({
      topics: [this.topics.telemetry, this.topics.roadUsers, this.topics.junctions],
      fromBeginning: false,
    });
    await this.consumer.run({ eachMessage: (payload) => this.handleMessage(payload) });
  }

  /**
   * Disconnects the consumer and producer.
   * @returns {Promise<void>}
   */
  async disconnect() {
    await this.consumer.disconnect();
    await this.producer.disconnect();
  }

  /**
   * Routes one Kafka message to the processor, then flushes any alerts it produced.
   * @param {{ topic: string, message: { value: Buffer | null } }} payload
   * @returns {Promise<void>}
   */
  async handleMessage({ topic, message }) {
    const obj = parseJson(topic, message.value);
    if (obj === null) return;
    try {
      this.route(topic, obj);
    } catch (err) {
      console.error(`[router] failed to process message from ${topic}: ${err.message}`);
    }
    await this.flushAlerts();
  }

  /**
   * Dispatches a parsed payload to the processor handler for its topic. Unknown topics are ignored.
   * @param {string} topic
   * @param {unknown} obj
   * @returns {void}
   */
  route(topic, obj) {
    if (topic === this.topics.telemetry) this.processor.handleTelemetry(obj);
    else if (topic === this.topics.roadUsers) this.processor.handleRoadUser(obj);
    else if (topic === this.topics.junctions) this.processor.handleJunction(obj);
  }

  /**
   * Publishes all queued alerts in one batched send, keyed by recipient. Empty outbox sends nothing.
   * @returns {Promise<void>}
   */
  async flushAlerts() {
    const alerts = this.outbox.splice(0);
    if (alerts.length === 0) return;
    try {
      await this.producer.send({
        topic: this.topics.alerts,
        messages: alerts.map((alert) => ({ key: alert.recipient_id, value: JSON.stringify(alert) })),
      });
    } catch (err) {
      // Re-queue instead of rethrowing: a rethrow makes Kafka redeliver the input message and
      // re-run state changes (SMS dedup, counters) for it.
      this.outbox.unshift(...alerts);
      console.error(`[router] alert publish failed, will retry on next flush: ${err.message}`);
    }
  }
}
