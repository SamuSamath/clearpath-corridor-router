/**
 * FILE: src/services/RoutingProcessor.js
 * PURPOSE: Turns ambulance telemetry, road user and junction events into routed
 *          alerts. Applies the emergency gate, junction expiry and pre-alert,
 *          road-user classification, auto-clear and SMS deduplication.
 *          Emits every outgoing alert synchronously through emitAlert.
 * CONNECTS TO: src/state/CorridorStateStore.js (state),
 *              src/domain/AlertPolicy.js (alert rules and constants),
 *              src/utils/geoMath.js (distance)
 */

import {
  AlertPolicy,
  isCorridorSegment,
  JUNCTION_SEGMENT,
  ROAD_USER_LOOKAHEAD_M,
  ROAD_USER_CLEAR_M,
  JUNCTION_LOOKAHEAD_M,
} from '../domain/AlertPolicy.js';
import { haversineMeters } from '../utils/geoMath.js';

/** Prefix that marks a junction id; junction keys are recipients of TRAFFIC_POLICE alerts. */
const JUNCTION_PREFIX = 'JNC-';

/**
 * Stateful router. Holds no state of its own; all state lives in the store.
 */
export class RoutingProcessor {
  /**
   * @param {{ store: object, policy?: AlertPolicy, emitAlert: (alert: object) => void }} deps
   */
  constructor({ store, policy = new AlertPolicy(), emitAlert }) {
    this.store = store;
    this.policy = policy;
    this.emitAlert = emitAlert;
  }

  /**
   * Processes one ambulance telemetry message.
   * Order matters: emergency gate, then junction expiry, then junction pre-alert.
   * @param {object} t ambulance telemetry
   */
  handleTelemetry(t) {
    this.store.recordProcessed();
    this.store.setAmbulance(t);
    if (t.emergency_active === false) {
      this.#clearAllFor(t.ambulance_id);
      return;
    }
    this.#expireJunctions(t);
    this.#preAlertJunctions(t);
  }

  /**
   * Processes one road user state message.
   * @param {object} u road user state
   */
  handleRoadUser(u) {
    this.store.recordProcessed();
    this.store.setRoadUser(u);
    if (!isCorridorSegment(u.segment_id)) {
      this.store.recordOffRouteDrop();
      return;
    }
    this.store.recordCorridorMatch();
    const amb = this.store.ambulance;
    if (!amb) return;
    const { ahead, distance } = this.policy.classifyRoadUser(amb, u);
    const key = this.store.keyOf(amb.ambulance_id, u.user_id);
    if (!ahead && distance > ROAD_USER_CLEAR_M && this.store.isActive(key)) {
      this.#emitRoadUserClear(amb.ambulance_id, u, key, distance);
      return;
    }
    if (ahead && distance <= ROAD_USER_LOOKAHEAD_M) {
      this.#alertRoadUser(amb, u, key, distance);
    }
  }

  /**
   * Processes one junction state message.
   * @param {object} j junction state
   */
  handleJunction(j) {
    this.store.recordProcessed();
    this.store.setJunction(j);
  }

  /**
   * Emits CLEARED for every active alert of this ambulance and deactivates them.
   * Used when the emergency ends.
   * @param {string} ambulanceId
   */
  #clearAllFor(ambulanceId) {
    for (const key of this.store.activeKeys(ambulanceId)) {
      this.emitAlert(this.#clearedFromKey(ambulanceId, key, 0));
      this.store.clearAlert(key);
    }
  }

  /**
   * Clears active junction alerts whose junction is no longer in upcoming_junctions.
   * @param {object} t ambulance telemetry
   */
  #expireJunctions(t) {
    const upcoming = new Set(t.upcoming_junctions ?? []);
    for (const key of this.store.activeKeys(t.ambulance_id)) {
      const { recipientId } = this.store.parseKey(key);
      if (!recipientId.startsWith(JUNCTION_PREFIX) || upcoming.has(recipientId)) continue;
      this.emitAlert(this.#clearedFromKey(t.ambulance_id, key, 0));
      this.store.clearAlert(key);
    }
  }

  /**
   * Emits junction pre-alerts for known upcoming junctions within JUNCTION_LOOKAHEAD_M.
   * @param {object} t ambulance telemetry
   */
  #preAlertJunctions(t) {
    for (const junctionId of t.upcoming_junctions ?? []) {
      const j = this.store.getJunction(junctionId);
      if (!j) continue;
      const distance = haversineMeters([t.latitude, t.longitude], [j.latitude, j.longitude]);
      if (distance > JUNCTION_LOOKAHEAD_M) continue;
      this.#emitJunctionAlert(t, j, distance);
    }
  }

  /**
   * Builds and emits one junction alert, applying SMS deduplication.
   * @param {object} t ambulance telemetry
   * @param {object} j junction state
   * @param {number} distance metres from ambulance to junction
   */
  #emitJunctionAlert(t, j, distance) {
    const eta = this.policy.junctionEta(distance, t.speed_kmh);
    const severity = this.policy.junctionSeverity(eta);
    const key = this.store.keyOf(t.ambulance_id, j.junction_id);
    const sendSms = !this.store.hasSms(key);
    if (!sendSms) this.store.recordSmsDedup();
    this.store.markSmsSent(key);
    this.store.markActive(key);
    this.emitAlert(this.policy.junctionAlert({ amb: t, junction: j, distance, eta, severity, sendSms }));
  }

  /**
   * Emits CLEARED for a road user that has fallen behind the ambulance, then deactivates it.
   * @param {string} ambulanceId
   * @param {object} u road user state
   * @param {string} key alert key
   * @param {number} distance metres from ambulance to road user
   */
  #emitRoadUserClear(ambulanceId, u, key, distance) {
    this.emitAlert(this.policy.clearedAlert({
      ambulanceId,
      recipientType: 'ROAD_USER',
      recipientId: u.user_id,
      segmentId: u.segment_id,
      distance,
    }));
    this.store.clearAlert(key);
  }

  /**
   * Builds and emits a road user approach alert, applying SMS deduplication.
   * @param {object} amb latest ambulance telemetry
   * @param {object} u road user state
   * @param {string} key alert key
   * @param {number} distance metres from ambulance to road user
   */
  #alertRoadUser(amb, u, key, distance) {
    const eta = this.policy.roadUserEta(distance, amb.speed_kmh, u.speed_kmh);
    const severity = this.policy.roadUserSeverity(eta, distance);
    const sendSms = !this.store.hasSms(key);
    if (!sendSms) this.store.recordSmsDedup();
    this.store.markSmsSent(key);
    this.store.markActive(key);
    this.emitAlert(this.policy.roadUserAlert({ amb, user: u, distance, eta, severity, sendSms }));
  }

  /**
   * Builds a CLEARED alert from a stored composite key. Junction keys map to
   * TRAFFIC_POLICE with their fixed segment; all others map to ROAD_USER.
   * @param {string} ambulanceId
   * @param {string} key composite alert key
   * @param {number} distance metres to report on the alert
   * @returns {object} RoutedAlert with severity CLEARED
   */
  #clearedFromKey(ambulanceId, key, distance) {
    const { recipientId } = this.store.parseKey(key);
    if (recipientId.startsWith(JUNCTION_PREFIX)) {
      return this.policy.clearedAlert({
        ambulanceId,
        recipientType: 'TRAFFIC_POLICE',
        recipientId,
        segmentId: JUNCTION_SEGMENT[recipientId],
        distance,
      });
    }
    return this.policy.clearedAlert({
      ambulanceId,
      recipientType: 'ROAD_USER',
      recipientId,
      segmentId: this.store.getRoadUser(recipientId)?.segment_id ?? 'UNKNOWN',
      distance,
    });
  }
}
