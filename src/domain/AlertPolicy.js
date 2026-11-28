/**
 * FILE: src/domain/AlertPolicy.js
 * PURPOSE: Stateless alert rules for the corridor router: ETA and severity maths, road-user and junction
 *          classification, and construction of the RoutedAlert shape the frontend consumes.
 *          Ported from C:\Caasdi\ClearPath\src\engine\sandboxEngine.ts (route(), armWords) and geo.ts.
 * CONNECTS TO: src/utils/geoMath.js (distance, heading), src/services/RoutingProcessor.js (caller).
 *              Pure: takes plain objects, returns plain objects, no I/O.
 */

import { haversineMeters, isAheadOfAmbulance } from '../utils/geoMath.js';

/** Road users further ahead than this are not alerted yet. */
export const ROAD_USER_LOOKAHEAD_M = 1500;
/** A road user this far behind the ambulance (and no longer ahead) gets its alert cleared. */
export const ROAD_USER_CLEAR_M = 35;
/** Junctions further ahead than this do not get a pre-alert. */
export const JUNCTION_LOOKAHEAD_M = 1800;
/** Fallback speed when a telemetry or road-user speed is missing. */
export const DEFAULT_SPEED_KMH = 40;

/** Maps each junction to the corridor segment it sits on. */
export const JUNCTION_SEGMENT = {
  'JNC-01': 'SEG-01',
  'JNC-02': 'SEG-02',
  'JNC-03': 'SEG-03',
  'JNC-04': 'SEG-04',
};

const KMH_TO_MPS = 1000 / 3600;
const MIN_REL_SPEED_MPS = 4;
const MIN_JUNCTION_SPEED_MPS = 5;

/**
 * True when a segment id belongs to the corridor (cross-street ids such as CROSS-01 do not).
 * @param {unknown} segmentId
 * @returns {boolean}
 */
export function isCorridorSegment(segmentId) {
  return typeof segmentId === 'string' && segmentId.startsWith('SEG-');
}

/**
 * Turns an approach arm id into spoken words, e.g. 'SOUTH_WEST_TO_NORTH_EAST' -> 'South West to North East'.
 * @param {string} arm
 * @returns {string}
 */
function armWords(arm) {
  return arm
    .split('_TO_')
    .map((part) =>
      part
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase()),
    )
    .join(' to ');
}

/**
 * Builds the shared RoutedAlert shape. Every alert carries segment_id (frontend contract).
 * @param {object} f - alert fields (see the individual factory methods)
 * @returns {object} RoutedAlert
 */
function buildAlert(f) {
  return {
    alert_id: `ALT-${f.ambulance_id}-${f.recipient_id}`,
    ambulance_id: f.ambulance_id,
    recipient_type: f.recipient_type,
    recipient_id: f.recipient_id,
    segment_id: f.segment_id,
    channels: f.channels,
    send_sms_now: f.send_sms_now,
    severity: f.severity,
    eta_seconds: f.eta_seconds,
    distance_meters: f.distance_meters,
    sms_text: f.sms_text,
    audio_and_banner_text: f.audio_and_banner_text,
    deep_link_url: f.deep_link_url,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Stateless policy: ETA, severity, classification and alert construction.
 */
export class AlertPolicy {
  /**
   * ETA for a road user ahead of the ambulance, using the closing speed (never below 4 m/s).
   * @param {number} distanceM - distance to the road user in metres
   * @param {number} ambSpeedKmh - ambulance speed (km/h)
   * @param {number} userSpeedKmh - road user speed (km/h)
   * @returns {number} whole seconds, minimum 1
   */
  roadUserEta(distanceM, ambSpeedKmh, userSpeedKmh) {
    const relSpeedMps = Math.max(
      ((ambSpeedKmh || DEFAULT_SPEED_KMH) - (userSpeedKmh || 0)) * KMH_TO_MPS,
      MIN_REL_SPEED_MPS,
    );
    return Math.max(1, Math.round(distanceM / relSpeedMps));
  }

  /**
   * Severity for a road-user alert.
   * @param {number} eta - seconds
   * @param {number} distanceM - metres
   * @returns {'IMMEDIATE_CLEARANCE'|'DIRECTIONAL_APPROACH'|'EARLY_WARNING'}
   */
  roadUserSeverity(eta, distanceM) {
    if (eta <= 25 || distanceM <= 250) return 'IMMEDIATE_CLEARANCE';
    if (eta <= 60 || distanceM <= 650) return 'DIRECTIONAL_APPROACH';
    return 'EARLY_WARNING';
  }

  /**
   * ETA to a junction at the ambulance speed (never below 5 m/s).
   * @param {number} distanceM - metres
   * @param {number} ambSpeedKmh - ambulance speed (km/h)
   * @returns {number} whole seconds, minimum 1
   */
  junctionEta(distanceM, ambSpeedKmh) {
    const speedMps = Math.max((ambSpeedKmh || DEFAULT_SPEED_KMH) * KMH_TO_MPS, MIN_JUNCTION_SPEED_MPS);
    return Math.max(1, Math.round(distanceM / speedMps));
  }

  /**
   * Severity for a junction alert.
   * @param {number} eta - seconds
   * @returns {'IMMEDIATE_CLEARANCE'|'DIRECTIONAL_APPROACH'}
   */
  junctionSeverity(eta) {
    return eta <= 35 ? 'IMMEDIATE_CLEARANCE' : 'DIRECTIONAL_APPROACH';
  }

  /**
   * Distance from the ambulance to a road user, and whether that user is ahead of the heading.
   * @param {{latitude:number, longitude:number, heading_deg:number}} amb - ambulance telemetry
   * @param {{latitude:number, longitude:number}} user - road-user state
   * @returns {{ahead: boolean, distance: number}}
   */
  classifyRoadUser(amb, user) {
    const ambPos = [amb.latitude, amb.longitude];
    const userPos = [user.latitude, user.longitude];
    return {
      ahead: isAheadOfAmbulance(ambPos, amb.heading_deg, userPos),
      distance: haversineMeters(ambPos, userPos),
    };
  }

  /**
   * RoutedAlert for a road user (SMS link plus live audio/banner).
   * @param {{amb: object, user: object, distance: number, eta: number, severity: string, sendSms: boolean}} p
   * @returns {object} RoutedAlert
   */
  roadUserAlert({ amb, user, distance, eta, severity, sendSms }) {
    const link = `/live/${user.segment_id}?amb=${amb.ambulance_id}`;
    return buildAlert({
      ambulance_id: amb.ambulance_id,
      recipient_type: 'ROAD_USER',
      recipient_id: user.user_id,
      segment_id: user.segment_id,
      channels: ['SMS_BROADCAST_LINK', 'LIVE_AUDIO_AND_BANNER'],
      send_sms_now: sendSms,
      severity,
      eta_seconds: eta,
      distance_meters: Math.round(distance),
      sms_text: sendSms
        ? `CLEARPATH ALERT: Ambulance approaching your road (ETA ${eta}s). Keep passage clear. Live map: ${link}`
        : null,
      audio_and_banner_text: `Emergency ambulance approaching from behind in ${eta} seconds. Move aside when safe.`,
      deep_link_url: `/live/${user.segment_id}?amb=${amb.ambulance_id}`,
    });
  }

  /**
   * RoutedAlert for traffic police at a junction (dispatch SMS link plus live audio/banner).
   * @param {{amb: object, junction: object, distance: number, eta: number, severity: string, sendSms: boolean}} p
   * @returns {object} RoutedAlert
   */
  junctionAlert({ amb, junction, distance, eta, severity, sendSms }) {
    const jid = junction.junction_id;
    const link = `/junction/${jid}?amb=${amb.ambulance_id}`;
    return buildAlert({
      ambulance_id: amb.ambulance_id,
      recipient_type: 'TRAFFIC_POLICE',
      recipient_id: jid,
      segment_id: JUNCTION_SEGMENT[jid],
      channels: ['JUNCTION_LINK', 'LIVE_AUDIO_AND_BANNER'],
      send_sms_now: sendSms,
      severity,
      eta_seconds: eta,
      distance_meters: Math.round(distance),
      sms_text: sendSms
        ? `CLEARPATH DISPATCH: Ambulance ${amb.ambulance_id} approaching ${jid} (${junction.junction_name}) from ${junction.approach_arm}. ETA ${eta}s. Open: ${link}`
        : null,
      audio_and_banner_text: `Ambulance ${amb.ambulance_id} approaching ${junction.junction_name} from ${armWords(junction.approach_arm)} in ${eta} seconds. Hold cross-traffic.`,
      deep_link_url: link,
    });
  }

  /**
   * CLEARED alert that ends a previously active alert.
   * @param {{ambulanceId: string, recipientType: string, recipientId: string, segmentId: string, distance: number}} p
   * @returns {object} RoutedAlert with severity 'CLEARED'
   */
  clearedAlert({ ambulanceId, recipientType, recipientId, segmentId, distance }) {
    return buildAlert({
      ambulance_id: ambulanceId,
      recipient_type: recipientType,
      recipient_id: recipientId,
      segment_id: segmentId,
      channels: recipientType === 'ROAD_USER' ? ['LIVE_AUDIO_AND_BANNER'] : ['JUNCTION_LINK'],
      send_sms_now: false,
      severity: 'CLEARED',
      eta_seconds: 0,
      distance_meters: Math.round(distance || 0),
      sms_text: null,
      audio_and_banner_text: 'Ambulance has passed. Alert cleared.',
      deep_link_url: null,
    });
  }
}
