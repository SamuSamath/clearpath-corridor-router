/**
 * FILE: test/config.test.js
 * PURPOSE: Verify router config validation: SSL mode selection, SASL mechanism normalisation, broker parsing,
 * PORT parsing and secret-free errors.
 * CONNECTS TO: src/config/env.js (loadConfig)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/env.js';

const BASE = { KAFKA_BROKER: 'b1:9093, ,b2:9093', KAFKA_USERNAME: 'u', KAFKA_PASSWORD: 'p', TEAM_PREFIX: 'team' };

describe('loadConfig: SSL mode', () => {
  it('defaults to ssl false (SASL_PLAINTEXT)', () => {
    assert.equal(loadConfig(BASE).kafka.ssl, false);
  });

  it('KAFKA_SSL=false yields ssl false', () => {
    assert.equal(loadConfig({ ...BASE, KAFKA_SSL: 'false' }).kafka.ssl, false);
  });

  it('KAFKA_SSL=true yields an options object with rejectUnauthorized false by default', () => {
    assert.deepEqual(loadConfig({ ...BASE, KAFKA_SSL: 'true' }).kafka.ssl, { rejectUnauthorized: false });
  });

  it('KAFKA_SSL_REJECT_UNAUTHORIZED=true is honoured when TLS is on', () => {
    const env = { ...BASE, KAFKA_SSL: 'true', KAFKA_SSL_REJECT_UNAUTHORIZED: 'true' };
    assert.deepEqual(loadConfig(env).kafka.ssl, { rejectUnauthorized: true });
  });

  it('accepts padded and upper-case KAFKA_SSL values', () => {
    assert.deepEqual(loadConfig({ ...BASE, KAFKA_SSL: '  TRUE ' }).kafka.ssl, { rejectUnauthorized: false });
    assert.equal(loadConfig({ ...BASE, KAFKA_SSL: ' False' }).kafka.ssl, false);
  });

  it('rejects a KAFKA_SSL value that is not true or false, naming the variable but not the value', () => {
    assert.throws(
      () => loadConfig({ ...BASE, KAFKA_SSL: 'yes' }),
      (err) => err.message.includes('KAFKA_SSL') && !err.message.includes('yes'),
    );
  });
});

describe('loadConfig: SASL mechanism', () => {
  it('defaults to scram-sha-256', () => {
    assert.equal(loadConfig(BASE).kafka.sasl.mechanism, 'scram-sha-256');
  });

  it('normalises padded upper-case values', () => {
    assert.equal(loadConfig({ ...BASE, KAFKA_SASL_MECHANISM: '  SCRAM-SHA-512 ' }).kafka.sasl.mechanism, 'scram-sha-512');
  });

  it('accepts plain', () => {
    assert.equal(loadConfig({ ...BASE, KAFKA_SASL_MECHANISM: 'PLAIN' }).kafka.sasl.mechanism, 'plain');
  });

  it('rejects an unknown mechanism, naming the variable only', () => {
    assert.throws(
      () => loadConfig({ ...BASE, KAFKA_SASL_MECHANISM: 'kerberos' }),
      (err) => err.message.includes('KAFKA_SASL_MECHANISM') && !err.message.includes('kerberos'),
    );
  });
});

describe('loadConfig: brokers and credentials', () => {
  it('splits brokers, trims them and drops empty entries', () => {
    assert.deepEqual([...loadConfig(BASE).kafka.brokers], ['b1:9093', 'b2:9093']);
  });

  it('keeps the password untrimmed and exposes username and mechanism under kafka.sasl', () => {
    const cfg = loadConfig({ ...BASE, KAFKA_PASSWORD: ' pw ', KAFKA_USERNAME: ' user ' });
    assert.equal(cfg.kafka.sasl.password, ' pw ');
    assert.equal(cfg.kafka.sasl.username, 'user');
  });

  it('lists every missing required variable by name and never echoes a supplied secret', () => {
    assert.throws(
      () => loadConfig({ KAFKA_PASSWORD: 'secret-pass' }),
      (err) =>
        err.message.includes('KAFKA_BROKER') &&
        err.message.includes('KAFKA_USERNAME') &&
        err.message.includes('TEAM_PREFIX') &&
        !err.message.includes('KAFKA_PASSWORD') &&
        !err.message.includes('secret-pass'),
    );
  });

  it('treats a broker list with no addresses as missing', () => {
    assert.throws(() => loadConfig({ ...BASE, KAFKA_BROKER: ' , ' }), /KAFKA_BROKER/);
  });
});

describe('loadConfig: port and top-level shape', () => {
  it('defaults PORT to 8080 and exposes teamPrefix', () => {
    const cfg = loadConfig(BASE);
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.teamPrefix, 'team');
  });

  it('parses a valid PORT as an integer', () => {
    assert.equal(loadConfig({ ...BASE, PORT: '9000' }).port, 9000);
  });

  it('rejects PORT outside 1..65535 or non-integer, naming the variable', () => {
    for (const bad of ['0', '70000', 'abc', '80.5']) {
      assert.throws(() => loadConfig({ ...BASE, PORT: bad }), /PORT/, `PORT=${bad}`);
    }
  });

  it('returns a frozen top-level config object', () => {
    assert.equal(Object.isFrozen(loadConfig(BASE)), true);
  });
});
