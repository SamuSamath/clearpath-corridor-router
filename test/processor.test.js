/**
 * FILE: test/processor.test.js
 * PURPOSE: Verify RoutingProcessor scenarios end to end with the real store and policy: SMS dedup, off-corridor drop,
 * emergency gate clearing, junction pre-alert with expiry, segment_id on every alert, and metrics counts.
 * CONNECTS TO: src/services/RoutingProcessor.js, src/state/CorridorStateStore.js, src/domain/AlertPolicy.js
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoutingProcessor } from '../src/services/RoutingProcessor.js';
import { CorridorStateStore } from '../src/state/CorridorStateStore.js';
import { AlertPolicy } from '../src/domain/AlertPolicy.js';

/**
 * Builds a processor wired to a real store and policy, collecting every emitted alert.
 * @returns {{ store: CorridorStateStore, alerts: object[], processor: RoutingProcessor }}
 */
function setup() {
  const store = new CorridorStateStore();
  const alerts = [];
  const processor = new RoutingProcessor({
    store,
    policy: new AlertPolicy(),
    emitAlert: (alert) => alerts.push(alert),
  });
  return { store, alerts, processor };
}

/** Ambulance telemetry at the origin heading north at 40 km/h. Overrides merge on top. */
const amb = (over = {}) => ({
  ambulance_id: 'AMB-1',
  latitude: 0,
  longitude: 0,
  heading_deg: 0,
  speed_kmh: 40,
  emergency_active: true,
  upcoming_junctions: [],
  ...over,
});

/** Road user about 556 m north of the origin on SEG-01. */
const road = (over = {}) => ({
  user_id: 'U-1',
  segment_id: 'SEG-01',
  latitude: 0.005,
  longitude: 0,
  speed_kmh: 0,
  ...over,
});

/** Junction about 1112 m north of the origin, approached from the SW arm. */
const junction = (over = {}) => ({
  junction_id: 'JNC-01',
  junction_name: 'Main St',
  approach_arm: 'SOUTH_WEST_TO_NORTH_EAST',
  latitude: 0.01,
  longitude: 0,
  ...over,
});

/**
 * Asserts every alert carries a non-empty string segment_id.
 * @param {object[]} alerts
 */
function assertSegmentIds(alerts) {
  for (const alert of alerts) {
    assert.ok(
      typeof alert.segment_id === 'string' && alert.segment_id.length > 0,
      `alert ${alert.alert_id} has no segment_id`,
    );
  }
}

describe('RoutingProcessor scenarios', () => {
  it('sends the SMS once per user and deduplicates on later evaluations', () => {
    const { store, alerts, processor } = setup();
    const user = road();
    processor.handleTelemetry(amb());
    processor.handleRoadUser(user);
    processor.handleTelemetry(amb({ latitude: 0.001 }));
    processor.handleRoadUser(user);

    assert.equal(alerts.length, 2);
    assert.equal(typeof alerts[0].sms_text, 'string');
    assert.equal(alerts[1].sms_text, null);
    assert.equal(store.snapshot().smsDeduplicated, 1);
    assertSegmentIds(alerts);
  });

  it('drops a CROSS segment road user without alerting but still stores it', () => {
    const { store, alerts, processor } = setup();
    processor.handleTelemetry(amb());
    processor.handleRoadUser(road({ segment_id: 'CROSS-01' }));

    assert.equal(alerts.length, 0);
    const snap = store.snapshot();
    assert.equal(snap.offRouteDropped, 1);
    assert.equal(snap.corridorMatched, 0);
    assert.equal(snap.roadUsers, 1);
  });

  it('emergency_active false clears every active alert with CLEARED severity', () => {
    const { store, alerts, processor } = setup();
    processor.handleJunction(junction());
    processor.handleTelemetry(amb({ upcoming_junctions: ['JNC-01'] }));
    processor.handleRoadUser(road());
    assert.equal(alerts.length, 2, 'junction pre-alert and road-user alert expected first');

    const before = alerts.length;
    processor.handleTelemetry(amb({ emergency_active: false }));
    const cleared = alerts.slice(before);

    assert.equal(cleared.length, 2);
    assert.ok(cleared.every((alert) => alert.severity === 'CLEARED'));
    assert.deepEqual(cleared.map((alert) => alert.recipient_type).sort(), ['ROAD_USER', 'TRAFFIC_POLICE']);
    const junctionClear = cleared.find((alert) => alert.recipient_type === 'TRAFFIC_POLICE');
    assert.equal(junctionClear.recipient_id, 'JNC-01');
    assert.equal(junctionClear.segment_id, 'SEG-01');
    assert.deepEqual(junctionClear.channels, ['JUNCTION_LINK']);
    assert.equal(store.snapshot().activeAlerts, 0);
    assertSegmentIds(alerts);
  });

  it('junction pre-alert is cleared on expiry and re-sends SMS if the junction returns', () => {
    const { store, alerts, processor } = setup();
    processor.handleJunction(junction());
    processor.handleTelemetry(amb({ upcoming_junctions: ['JNC-01'] }));

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].recipient_type, 'TRAFFIC_POLICE');
    assert.equal(alerts[0].severity, 'DIRECTIONAL_APPROACH');
    assert.equal(alerts[0].segment_id, 'SEG-01');

    processor.handleTelemetry(amb({ upcoming_junctions: [] }));
    assert.equal(alerts.length, 2);
    assert.equal(alerts[1].severity, 'CLEARED');
    assert.equal(alerts[1].recipient_id, 'JNC-01');
    assert.equal(store.snapshot().activeAlerts, 0);

    processor.handleTelemetry(amb({ upcoming_junctions: ['JNC-01'] }));
    assert.equal(typeof alerts[2].sms_text, 'string', 'SMS must re-send after clearAlert');
    assertSegmentIds(alerts);
  });

  it('does not pre-alert a junction beyond 1800 m', () => {
    const { alerts, processor } = setup();
    processor.handleJunction(junction({ latitude: 0.02 }));
    processor.handleTelemetry(amb({ upcoming_junctions: ['JNC-01'] }));
    assert.equal(alerts.length, 0);
  });
});

describe('RoutingProcessor output and metrics', () => {
  it('every alert in a mixed run has a non-empty string segment_id', () => {
    const { alerts, processor } = setup();
    processor.handleJunction(junction({ junction_id: 'JNC-03', latitude: 0.01 }));
    processor.handleTelemetry(amb({ upcoming_junctions: ['JNC-03'] }));
    processor.handleRoadUser(road({ segment_id: 'SEG-03' }));
    processor.handleRoadUser(road({ user_id: 'U-2', segment_id: 'CROSS-02' }));
    processor.handleTelemetry(amb({ emergency_active: false }));

    assert.ok(alerts.length >= 3);
    assertSegmentIds(alerts);
  });

  it('snapshot counts processed, matched, dropped and deduplicated events', () => {
    const { store, processor } = setup();
    processor.handleTelemetry(amb());                                     // processed 1
    processor.handleRoadUser(road());                                     // processed 2, matched 1, sms sent
    processor.handleRoadUser(road({ user_id: 'U-9', segment_id: 'CROSS-01' })); // processed 3, dropped 1
    processor.handleRoadUser(road());                                     // processed 4, matched 2, sms dedup 1
    processor.handleJunction(junction());                                 // processed 5

    assert.deepEqual(store.snapshot(), {
      ambulance_id: 'AMB-1',
      emergency_active: true,
      roadUsers: 2,
      junctions: 1,
      activeAlerts: 1,
      corridorMatched: 2,
      offRouteDropped: 1,
      smsDeduplicated: 1,
      processedEvents: 5,
    });
  });

  it('does not throw on a road-user message that arrives before any telemetry', () => {
    const { alerts, processor } = setup();
    assert.doesNotThrow(() => processor.handleRoadUser(road()));
    assert.equal(alerts.length, 0);
  });
});
