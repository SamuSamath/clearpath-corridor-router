/**
 * FILE: src/utils/geoMath.js
 * PURPOSE: Pure geodesy helpers (haversine distance, local east/north offsets, heading dot product)
 *          used by the corridor router to decide distance and whether a road user is ahead of the ambulance.
 * CONNECTS TO: src/domain/AlertPolicy.js (classifyRoadUser), src/services/RoutingProcessor.js (via policy).
 *              Ported from C:\Caasdi\ClearPath\src\lib\geo.ts (haversine, enuOffset, headingDot).
 */

const EARTH_RADIUS_M = 6371000;

/**
 * Converts degrees to radians.
 * @param {number} deg
 * @returns {number}
 */
const toRad = (deg) => (deg * Math.PI) / 180;

/**
 * Great-circle distance between two points.
 * @param {[number, number]} a - [latitude, longitude] in degrees
 * @param {[number, number]} b - [latitude, longitude] in degrees
 * @returns {number} distance in metres
 */
export function haversineMeters(a, b) {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(s));
}

/**
 * Local east/north offset of b relative to a. Equirectangular projection, accurate enough at corridor scale.
 * @param {[number, number]} a - origin [latitude, longitude]
 * @param {[number, number]} b - target [latitude, longitude]
 * @returns {[number, number]} [east, north] in metres
 */
export function enuOffset(a, b) {
  const east = toRad(b[1] - a[1]) * EARTH_RADIUS_M * Math.cos(toRad((a[0] + b[0]) / 2));
  const north = toRad(b[0] - a[0]) * EARTH_RADIUS_M;
  return [east, north];
}

/**
 * Dot product of the heading unit vector with the vector from origin to target.
 * Negative means the target lies behind the heading direction.
 * @param {[number, number]} origin - [latitude, longitude]
 * @param {number} headingDeg - compass heading in degrees (0 = north, clockwise)
 * @param {[number, number]} target - [latitude, longitude]
 * @returns {number} projection in metres along the heading
 */
export function headingDot(origin, headingDeg, target) {
  const [east, north] = enuOffset(origin, target);
  const h = toRad(headingDeg);
  return east * Math.sin(h) + north * Math.cos(h);
}

/**
 * True when the target is on the forward half-plane of the ambulance heading.
 * @param {[number, number]} ambPos - ambulance [latitude, longitude]
 * @param {number} headingDeg - ambulance heading in degrees
 * @param {[number, number]} targetPos - target [latitude, longitude]
 * @returns {boolean}
 */
export function isAheadOfAmbulance(ambPos, headingDeg, targetPos) {
  return headingDot(ambPos, headingDeg, targetPos) >= 0;
}
