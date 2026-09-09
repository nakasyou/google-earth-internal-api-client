import type { Bounds, LatLng } from './types'

export function validateLocation(point: LatLng) {
  if (
    !Number.isFinite(point.latitude) ||
    point.latitude < -90 ||
    point.latitude > 90 ||
    !Number.isFinite(point.longitude) ||
    point.longitude < -180 ||
    point.longitude > 180
  )
    throw new RangeError('Latitude must be -90..90 and longitude -180..180')
}
export function validateBounds(b: Bounds) {
  validateLocation({ latitude: b.north, longitude: b.east })
  validateLocation({ latitude: b.south, longitude: b.west })
  if (b.north < b.south) throw new RangeError('north must be >= south')
}
export function insideBounds(p: LatLng, b: Bounds) {
  return (
    p.latitude >= b.south &&
    p.latitude <= b.north &&
    (b.west <= b.east
      ? p.longitude >= b.west && p.longitude <= b.east
      : p.longitude >= b.west || p.longitude <= b.east)
  )
}
/** Horizontal octant bits; both altitude branches must be checked against metadata. */
export function horizontalOctants(point: LatLng, level: number): number[] {
  validateLocation(point)
  if (!Number.isInteger(level) || level < 2 || level > 22)
    throw new RangeError('Level must be 2..22')
  const lon = point.longitude === 180 ? -180 : point.longitude
  const quadrant = Math.floor((lon + 180) / 90)
  const north = point.latitude >= 0
  const path = [Math.floor(quadrant / 2) + (north ? 2 : 0), (quadrant % 2) + (north ? 0 : 2)]
  let southLat = north ? 0 : -90,
    northLat = north ? 90 : 0
  let west = -180 + quadrant * 90,
    east = west + 90
  while (path.length < level) {
    const midLat = (southLat + northLat) / 2,
      midLon = (west + east) / 2
    let digit = 0
    if (point.latitude >= midLat) {
      southLat = midLat
      digit += 2
    } else northLat = midLat
    if (northLat !== 90 && southLat !== -90) {
      if (lon >= midLon) {
        west = midLon
        digit++
      } else east = midLon
    }
    path.push(digit)
  }
  return path
}
