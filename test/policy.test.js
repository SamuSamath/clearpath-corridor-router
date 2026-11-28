/**
 * FILE: test/policy.test.js
 * PURPOSE: Verify geometry helpers, ETA and severity boundaries, and the shape and text of every alert builder.
 * CONNECTS TO: src/utils/geoMath.js, src/domain/AlertPolicy.js
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { haversineMeters, enuOffset, headingDot, isAheadOfAmbulance } from '../src/utils/geoMath.js';
import {
  AlertPolicy,
  isCorridorSegment,
  JUNCTION_SEGMENT,
  ROAD_USER_LOOKAHEAD_M,
  ROAD_USER_CLEAR_M,
  JUNCTION_LOOKAHEAD_M,
  DEFAULT_SPEED_KMH,
} from '../src/domain/AlertPolicy.js';

// Keys of the shared RoutedAlert shape as listed in the spec (14 names, not 11).
const ROUTED_ALERT_KEYS = [
  'alert_id', 'ambulance_id', 'recipient_type', 'recipient_id', 'segment_id', 'channels', 'send_sms_now',
  'severity', 'eta_seconds', 'distance_meters', 'sms_text', 'audio_and_banner_text', 'deep_link_url', 'timestamp',
];

const policy = new AlertPolicy();

/**
 * Asserts actual is within tol of expected.
 * @param {number} actual
 * @param {number} expected
 * @param {number} tol
 * @param {string} label
 */
function near(actual, expected, tol, label = 'value') {
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: expected ~${expected} (+/-${tol}), got ${actual}`);
}

/** @returns {object} A road-user alert input with sensible defaults; overrides merge on top. */
function roadAlertInput(overrides = {}) {
  return {
    amb: { ambulance_id: 'AMB-1', latitude: 0, longitude: 0, heading_deg: 0, speed_kmh: 40 },
    user: { user_id: 'U-7', segment_id: 'SEG-02', latitude: 0.005, longitude: 0, speed_kmh: 0 },
    distance: 555.9,
    eta: 50,
    severity: 'DIRECTIONAL_APPROACH',
    sendSms: true,
    ...overrides,
  };
}

/** @returns {object} A junction alert input with sensible defaults; overrides merge on top. */
function junctionAlertInput(overrides = {}) {
  return {
    amb: { ambulance_id: 'AMB-1', latitude: 0, longitude: 0, heading_deg: 0, speed_kmh: 40 },
    junction: {
      junction_id: 'JNC-02',
      junction_name: 'Main St & 5th Ave',
      approach_arm: 'SOUTH_WEST_TO_NORTH_EAST',
      latitude: 0.01,
      longitude: 0,
    },
    distance: 400,
    eta: 20,
    severity: 'DIRECTIONAL_APPROACH',
    sendSms: true,
    ...overrides,
  };
}

describe('constants and segment helpers', () => {
  it('exports the documented thresholds and junction mapping', () => {
    assert.equal(ROAD_USER_LOOKAHEAD_M, 1500);
    assert.equal(ROAD_USER_CLEAR_M, 35);
    assert.equal(JUNCTION_LOOKAHEAD_M, 1800);
    assert.equal(DEFAULT_SPEED_KMH, 40);
    assert.deepEqual(JUNCTION_SEGMENT, {
      'JNC-01': 'SEG-01',
      'JNC-02': 'SEG-02',
      'JNC-03': 'SEG-03',
      'JNC-04': 'SEG-04',
    });
  });

  it('isCorridorSegment accepts SEG- ids and rejects everything else', () => {
    assert.equal(isCorridorSegment('SEG-01'), true);
    assert.equal(isCorridorSegment('SEG-04'), true);
    assert.equal(isCorridorSegment('CROSS-01'), false);
    assert.equal(isCorridorSegment(''), false);
    assert.equal(isCorridorSegment(undefined), false);
    assert.equal(isCorridorSegment(null), false);
  });
});

describe('geoMath', () => {
  it('haversineMeters is zero for identical points', () => {
    assert.equal(haversineMeters([12.5, 77.6], [12.5, 77.6]), 0);
  });

  it('haversineMeters gives about 111195 m per degree of latitude', () => {
    near(haversineMeters([0, 0], [1, 0]), 111195, 1, 'one degree');
  });

  it('enuOffset returns [east, north] in metres for a northward offset', () => {
    const [east, north] = enuOffset([0, 0], [0.001, 0]);
    near(east, 0, 0.5, 'east');
    near(north, 111.19, 0.5, 'north');
  });

  it('enuOffset returns [east, north] in metres for an eastward offset', () => {
    const [east, north] = enuOffset([0, 0], [0, 0.001]);
    near(east, 111.19, 0.5, 'east');
    near(north, 0, 0.5, 'north');
  });

  it('headingDot is positive for a target ahead along the heading and negative behind', () => {
    assert.ok(headingDot([0, 0], 0, [0.001, 0]) > 100);
    assert.ok(headingDot([0, 0], 0, [-0.001, 0]) < -100);
  });

  it('isAheadOfAmbulance covers the compass direction cases', () => {
    const origin = [0, 0];
    assert.equal(isAheadOfAmbulance(origin, 0, [0.001, 0]), true, 'heading N, target N');
    assert.equal(isAheadOfAmbulance(origin, 0, [-0.001, 0]), false, 'heading N, target S');
    assert.equal(isAheadOfAmbulance(origin, 90, [0, 0.001]), true, 'heading E, target E');
    assert.equal(isAheadOfAmbulance(origin, 90, [0, -0.001]), false, 'heading E, target W');
    assert.equal(isAheadOfAmbulance(origin, 180, [-0.001, 0]), true, 'heading S, target S');
    assert.equal(isAheadOfAmbulance(origin, 45, [0.001, 0.001]), true, 'heading NE, target NE');
    assert.equal(isAheadOfAmbulance(origin, 45, [-0.001, -0.001]), false, 'heading NE, target SW');
  });
});

describe('AlertPolicy ETA', () => {
  it('roadUserEta uses the closing speed (40 km/h vs stationary user)', () => {
    // 40 km/h = 11.11 m/s, so 1000 m closes in 90 s.
    assert.equal(policy.roadUserEta(1000, 40, 0), 90);
  });

  it('roadUserEta treats null speeds as the defaults', () => {
    assert.equal(policy.roadUserEta(1000, null, null), 90);
  });

  it('roadUserEta floors the closing speed at 4 m/s when speeds match or user is faster', () => {
    assert.equal(policy.roadUserEta(40, 40, 40), 10);
    assert.equal(policy.roadUserEta(400, 40, 60), 100);
  });

  it('roadUserEta never returns less than 1 second', () => {
    assert.equal(policy.roadUserEta(0, 40, 0), 1);
  });

  it('junctionEta uses the ambulance speed', () => {
    assert.equal(policy.junctionEta(400, 40), 36);
    assert.equal(policy.junctionEta(400, null), 36);
  });

  it('junctionEta floors the speed at 5 m/s and never returns less than 1 second', () => {
    assert.equal(policy.junctionEta(50, 1), 10);
    assert.equal(policy.junctionEta(0, 40), 1);
  });
});

describe('AlertPolicy severity', () => {
  it('roadUserSeverity switches at eta 25 / 26', () => {
    assert.equal(policy.roadUserSeverity(25, 1000), 'IMMEDIATE_CLEARANCE');
    assert.equal(policy.roadUserSeverity(26, 1000), 'DIRECTIONAL_APPROACH');
  });

  it('roadUserSeverity switches at distance 250 / 251 for immediate clearance', () => {
    assert.equal(policy.roadUserSeverity(26, 250), 'IMMEDIATE_CLEARANCE');
    assert.equal(policy.roadUserSeverity(26, 251), 'DIRECTIONAL_APPROACH');
  });

  it('roadUserSeverity switches at eta 60 / 61 and distance 650 / 651', () => {
    assert.equal(policy.roadUserSeverity(60, 1000), 'DIRECTIONAL_APPROACH');
    assert.equal(policy.roadUserSeverity(61, 650), 'DIRECTIONAL_APPROACH');
    assert.equal(policy.roadUserSeverity(61, 651), 'EARLY_WARNING');
  });

  it('junctionSeverity switches at eta 35 / 36', () => {
    assert.equal(policy.junctionSeverity(35), 'IMMEDIATE_CLEARANCE');
    assert.equal(policy.junctionSeverity(36), 'DIRECTIONAL_APPROACH');
  });
});

describe('AlertPolicy classifyRoadUser', () => {
  const amb = { latitude: 0, longitude: 0, heading_deg: 0 };

  it('reports a user north of a northbound ambulance as ahead, with distance', () => {
    const result = policy.classifyRoadUser(amb, { latitude: 0.001, longitude: 0 });
    assert.equal(result.ahead, true);
    near(result.distance, 111.19, 0.5, 'distance');
  });

  it('reports a user south of a northbound ambulance as not ahead', () => {
    const result = policy.classifyRoadUser(amb, { latitude: -0.001, longitude: 0 });
    assert.equal(result.ahead, false);
    near(result.distance, 111.19, 0.5, 'distance');
  });
});

describe('AlertPolicy roadUserAlert', () => {
  it('returns a plain object with exactly the spec RoutedAlert keys and expected values', () => {
    const alert = policy.roadUserAlert(roadAlertInput());
    assert.deepEqual(Object.keys(alert).sort(), [...ROUTED_ALERT_KEYS].sort());
    assert.equal(alert.alert_id, 'ALT-AMB-1-U-7');
    assert.equal(alert.ambulance_id, 'AMB-1');
    assert.equal(alert.recipient_type, 'ROAD_USER');
    assert.equal(alert.recipient_id, 'U-7');
    assert.equal(alert.segment_id, 'SEG-02');
    assert.deepEqual(alert.channels, ['SMS_BROADCAST_LINK', 'LIVE_AUDIO_AND_BANNER']);
    assert.equal(alert.severity, 'DIRECTIONAL_APPROACH');
    assert.equal(alert.eta_seconds, 50);
    near(alert.distance_meters, 555.9, 1, 'distance_meters');
    assert.equal(alert.deep_link_url, '/live/SEG-02?amb=AMB-1');
    assert.equal(typeof alert.send_sms_now, 'boolean');
    assert.equal(new Date(alert.timestamp).toISOString(), alert.timestamp);
  });

  it('sets segment_id from the user record', () => {
    const alert = policy.roadUserAlert(
      roadAlertInput({ user: { user_id: 'U-9', segment_id: 'SEG-03', latitude: 0, longitude: 0 } }),
    );
    assert.equal(alert.segment_id, 'SEG-03');
  });

  it('builds the SMS and audio text when sendSms is true', () => {
    const alert = policy.roadUserAlert(roadAlertInput());
    assert.ok(alert.sms_text.startsWith('CLEARPATH ALERT: Ambulance approaching your road (ETA 50s). Keep passage clear. Live map: '));
    assert.equal(alert.audio_and_banner_text, 'Emergency ambulance approaching from behind in 50 seconds. Move aside when safe.');
  });

  it('sets sms_text to null for both builders when sendSms is false', () => {
    assert.equal(policy.roadUserAlert(roadAlertInput({ sendSms: false })).sms_text, null);
    assert.equal(policy.junctionAlert(junctionAlertInput({ sendSms: false })).sms_text, null);
  });
});

describe('AlertPolicy junctionAlert', () => {
  it('maps JNC-01..JNC-04 to SEG-01..SEG-04', () => {
    for (const [junctionId, segment] of Object.entries(JUNCTION_SEGMENT)) {
      const alert = policy.junctionAlert(
        junctionAlertInput({ junction: { ...junctionAlertInput().junction, junction_id: junctionId } }),
      );
      assert.equal(alert.segment_id, segment, junctionId);
      assert.equal(alert.recipient_id, junctionId);
    }
  });

  it('returns the traffic-police shape, title-cased arm text and deep link', () => {
    const alert = policy.junctionAlert(junctionAlertInput());
    assert.deepEqual(Object.keys(alert).sort(), [...ROUTED_ALERT_KEYS].sort());
    assert.equal(alert.recipient_type, 'TRAFFIC_POLICE');
    assert.equal(alert.recipient_id, 'JNC-02');
    assert.equal(alert.segment_id, 'SEG-02');
    assert.deepEqual(alert.channels, ['JUNCTION_LINK', 'LIVE_AUDIO_AND_BANNER']);
    assert.equal(alert.deep_link_url, '/junction/JNC-02?amb=AMB-1');
    assert.equal(
      alert.audio_and_banner_text,
      'Ambulance AMB-1 approaching Main St & 5th Ave from South West to North East in 20 seconds. Hold cross-traffic.',
    );
    assert.ok(alert.sms_text.startsWith('CLEARPATH DISPATCH: Ambulance AMB-1 approaching JNC-02 (Main St & 5th Ave) from SOUTH_WEST_TO_NORTH_EAST. ETA 20s.'));
  });
});

describe('AlertPolicy clearedAlert', () => {
  it('builds a road-user cleared alert with rounded distance and live-audio channel', () => {
    const alert = policy.clearedAlert({
      ambulanceId: 'AMB-1',
      recipientType: 'ROAD_USER',
      recipientId: 'U-7',
      segmentId: 'SEG-02',
      distance: 37.6,
    });
    assert.equal(alert.alert_id, 'ALT-AMB-1-U-7');
    assert.equal(alert.recipient_type, 'ROAD_USER');
    assert.equal(alert.segment_id, 'SEG-02');
    assert.equal(alert.severity, 'CLEARED');
    assert.equal(alert.send_sms_now, false);
    assert.equal(alert.eta_seconds, 0);
    assert.equal(alert.distance_meters, 38);
    assert.equal(alert.sms_text, null);
    assert.equal(alert.audio_and_banner_text, 'Ambulance has passed. Alert cleared.');
    assert.equal(alert.deep_link_url, null);
    assert.deepEqual(alert.channels, ['LIVE_AUDIO_AND_BANNER']);
  });

  it('uses the junction channel for traffic-police clears and defaults distance to 0', () => {
    const alert = policy.clearedAlert({
      ambulanceId: 'AMB-1',
      recipientType: 'TRAFFIC_POLICE',
      recipientId: 'JNC-01',
      segmentId: 'SEG-01',
    });
    assert.deepEqual(alert.channels, ['JUNCTION_LINK']);
    assert.equal(alert.distance_meters, 0);
    assert.equal(alert.recipient_type, 'TRAFFIC_POLICE');
  });
});
