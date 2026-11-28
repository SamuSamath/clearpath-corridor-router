/**
 * FILE: src/state/CorridorStateStore.js
 * PURPOSE: In-memory corridor state: latest ambulance telemetry, road users,
 *          junctions, active alert keys, SMS dedup keys and processing metrics.
 *          Callers mutate state only through these methods; the Maps and Sets
 *          are private to the class.
 * CONNECTS TO: src/services/RoutingProcessor.js (sole writer during processing)
 */

/** Metric counters tracked by the store. */
const METRIC_NAMES = ['corridorMatched', 'offRouteDropped', 'smsDeduplicated', 'processedEvents'];

/**
 * In-memory state for one ambulance corridor.
 */
export class CorridorStateStore {
  /** Creates an empty store. */
  constructor() {
    /** @type {object|null} Latest ambulance telemetry, or null before the first message. */
    this.ambulance = null;
    /** @type {Map<string, object>} road user_id -> latest RoadUserState */
    this.#roadUsers = new Map();
    /** @type {Map<string, object>} junction_id -> latest JunctionState */
    this.#junctions = new Map();
    /** @type {Set<string>} keys of alerts currently active (ambulanceId:recipientId) */
    this.#activeAlerts = new Set();
    /** @type {Set<string>} keys for which an SMS has been sent during the current episode */
    this.#smsSentOnce = new Set();
    /** @type {Record<string, number>} processing counters */
    this.#metrics = Object.fromEntries(METRIC_NAMES.map((name) => [name, 0]));
  }

  #roadUsers;
  #junctions;
  #activeAlerts;
  #smsSentOnce;
  #metrics;

  /**
   * Stores the latest ambulance telemetry.
   * @param {object} telemetry
   */
  setAmbulance(telemetry) {
    this.ambulance = telemetry;
  }

  /**
   * Stores the latest state of a road user, keyed by user_id.
   * @param {object} user
   */
  setRoadUser(user) {
    this.#roadUsers.set(user.user_id, user);
  }

  /**
   * Returns the stored road user state, or undefined if unknown.
   * @param {string} userId
   * @returns {object|undefined}
   */
  getRoadUser(userId) {
    return this.#roadUsers.get(userId);
  }

  /**
   * Stores the latest state of a junction, keyed by junction_id.
   * @param {object} junction
   */
  setJunction(junction) {
    this.#junctions.set(junction.junction_id, junction);
  }

  /**
   * Returns the stored junction state, or undefined if unknown.
   * @param {string} junctionId
   * @returns {object|undefined}
   */
  getJunction(junctionId) {
    return this.#junctions.get(junctionId);
  }

  /**
   * Builds the composite key identifying one alert: ambulance plus recipient.
   * @param {string} ambulanceId
   * @param {string} recipientId
   * @returns {string}
   */
  keyOf(ambulanceId, recipientId) {
    return `${ambulanceId}:${recipientId}`;
  }

  /**
   * Splits a composite key back into its parts. Splits on the first colon only.
   * @param {string} key
   * @returns {{ ambulanceId: string, recipientId: string }}
   */
  parseKey(key) {
    const idx = key.indexOf(':');
    if (idx === -1) return { ambulanceId: key, recipientId: '' };
    return { ambulanceId: key.slice(0, idx), recipientId: key.slice(idx + 1) };
  }

  /**
   * @param {string} key
   * @returns {boolean} true if an alert for this key is currently active.
   */
  isActive(key) {
    return this.#activeAlerts.has(key);
  }

  /**
   * Marks an alert key as active.
   * @param {string} key
   */
  markActive(key) {
    this.#activeAlerts.add(key);
  }

  /**
   * @param {string} key
   * @returns {boolean} true if an SMS was already sent for this key.
   */
  hasSms(key) {
    return this.#smsSentOnce.has(key);
  }

  /**
   * Records that an SMS was sent for this key.
   * @param {string} key
   */
  markSmsSent(key) {
    this.#smsSentOnce.add(key);
  }

  /**
   * Deactivates an alert and forgets its SMS state, so a later episode may send SMS again.
   * @param {string} key
   */
  clearAlert(key) {
    this.#activeAlerts.delete(key);
    this.#smsSentOnce.delete(key);
  }

  /**
   * Lists the active alert keys that belong to one ambulance.
   * @param {string} ambulanceId
   * @returns {string[]} A new array, safe to iterate while clearing alerts.
   */
  activeKeys(ambulanceId) {
    return [...this.#activeAlerts].filter((key) => this.parseKey(key).ambulanceId === ambulanceId);
  }

  /** Increments the corridorMatched counter. */
  recordCorridorMatch() {
    this.#metrics.corridorMatched += 1;
  }

  /** Increments the offRouteDropped counter. */
  recordOffRouteDrop() {
    this.#metrics.offRouteDropped += 1;
  }

  /** Increments the smsDeduplicated counter. */
  recordSmsDedup() {
    this.#metrics.smsDeduplicated += 1;
  }

  /** Increments the processedEvents counter. */
  recordProcessed() {
    this.#metrics.processedEvents += 1;
  }

  /**
   * Returns a plain summary of the current state, without internal collections.
   * @returns {{ ambulance_id: string|null, emergency_active: boolean|null, roadUsers: number,
   *   junctions: number, activeAlerts: number, corridorMatched: number, offRouteDropped: number,
   *   smsDeduplicated: number, processedEvents: number }}
   */
  snapshot() {
    return {
      ambulance_id: this.ambulance?.ambulance_id ?? null,
      emergency_active: this.ambulance?.emergency_active ?? null,
      roadUsers: this.#roadUsers.size,
      junctions: this.#junctions.size,
      activeAlerts: this.#activeAlerts.size,
      ...this.#metrics,
    };
  }
}
