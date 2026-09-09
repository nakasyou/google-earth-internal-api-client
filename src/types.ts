export interface LatLng {
  latitude: number
  longitude: number
}
export interface Bounds {
  north: number
  south: number
  east: number
  west: number
}
export interface RequestOptions {
  signal?: AbortSignal
}
export type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>
export interface ClientOptions {
  fetch?: FetchFunction
  rockTreeUrl?: string
  searchUrl?: string
  timeoutMs?: number
  /** Maximum response size, enforced while reading the body. Default 32 MiB. */
  maxResponseBytes?: number
  /** Successful raw response cache entries (LRU), default 32. */
  cacheEntries?: number
  cacheTtlMs?: number
  language?: string
}
export interface PlanetoidMetadata {
  radius: number
  rootEpoch: number
  minTerrainAltitude?: number
  maxTerrainAltitude?: number
}
export interface NodeMetadata {
  path: string
  flags: number
  epoch: number
  bulkMetadataEpoch: number
  imageryEpoch?: number
  availableTextureFormats: number
  metersPerTexel: number
  hasData: boolean
  isLeaf: boolean
}
export interface BulkMetadata {
  path: string
  epoch: number
  nodes: NodeMetadata[]
}
export interface Texture {
  /** Wire format: 1 JPEG, 2 DXT1, 3 ETC1, 4/5 PVRTC, 6 CRN-DXT1. */
  format: number
  width: number
  height: number
  data: Uint8Array[]
}
export interface Mesh {
  /** Interleaved local XYZ coordinates. Apply matrixGlobeFromMesh for ECEF metres. */
  positions: Float32Array
  /** Non-degenerate triangle list with alternating strip winding resolved. */
  indices: Uint32Array
  /** Normalized texture coordinates, bottom-left UV convention. */
  uv?: Float32Array
  /** Index-strip ranges grouped into the protocol's layers. */
  layerBounds: Uint32Array
  triangleStrip: Uint32Array
  textures: Texture[]
  meshId?: number
}
export interface MeshTile {
  path: string
  epoch: number
  /** Column-major 4x4 affine transform, local mesh to Earth-centred XYZ metres. */
  matrixGlobeFromMesh: Float64Array
  meshes: Mesh[]
  copyrightIds: number[]
}
export interface MeshesAtResult {
  requestedLevel: number
  /** The exact requested level is used; no silent lower-resolution fallback. */
  level: number
  nodes: NodeMetadata[]
  tiles: MeshTile[]
}
export interface SearchOptions extends RequestOptions {
  language?: string
  region?: string
  /** Ranking bias; use getBuildingLabels bounds for strict post-filtering. */
  location?: LatLng
  span?: { latitude: number; longitude: number }
}
export interface Place extends LatLng {
  id?: string
  name: string
  address?: string
  phone?: string
  website?: string
  description?: string
  machineId?: string
}
export interface SearchResult {
  query: string
  places: Place[]
  moreAvailable: boolean
  sourceUrl: string
}
export interface BuildingLabel extends LatLng {
  text: string
  placeId?: string
  address?: string
  source: 'earth-search'
}
export interface BuildingLabelOptions extends SearchOptions {
  /** A building/landmark name or place query. The server returns POIs, not mesh IDs. */
  query: string
  bounds?: Bounds
}
