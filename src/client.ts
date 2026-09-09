import { NoDataError, ProtocolError } from './errors'
import { horizontalOctants, insideBounds, validateBounds } from './geo'
import { decodeMeshTile } from './mesh'
import { parseSearch, searchUrl } from './search'
import { Transport } from './transport'
import { Message } from './wire'
import type {
  BuildingLabel,
  BuildingLabelOptions,
  BulkMetadata,
  ClientOptions,
  LatLng,
  MeshesAtResult,
  MeshTile,
  NodeMetadata,
  PlanetoidMetadata,
  RequestOptions,
  SearchOptions,
  SearchResult,
} from './types'

function pathValue(path: string, root = false) {
  if (!(root ? /^[0-7]{0,22}$/ : /^[0-7]{1,22}$/).test(path))
    throw new RangeError('Octant path must contain only 0..7 (maximum 22 digits)')
}
function epochValue(epoch: number) {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > 0xffffffff)
    throw new RangeError('Epoch must be a positive uint32')
}
function endpoint(value: string): string {
  const url = new URL(value)
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new RangeError('Endpoint must be HTTP(S), without credentials, query or fragment')
  return url.href
}
function decodeBulk(bytes: Uint8Array, path: string, epoch: number): BulkMetadata {
  const bulk = new Message(bytes),
    head = bulk.messages(2)[0]
  if (!head || head.string(1) !== path || head.number(2) !== epoch)
    throw new ProtocolError('BulkMetadata head does not match the request')
  const resolutions = bulk.numbers(4, 'float')
  const nodes = bulk.messages(1).map((m) => {
    if (!m.has(1)) throw new ProtocolError('Node is missing path_and_flags')
    const packed = m.number(1),
      depth = (packed % 4) + 1
    let bits = Math.floor(packed / 4),
      relative = ''
    for (let i = 0; i < depth; i++) {
      relative += bits % 8
      bits = Math.floor(bits / 8)
    }
    const flags = bits
    const result: NodeMetadata = {
      path: path + relative,
      flags,
      epoch: m.number(2, epoch),
      bulkMetadataEpoch: m.number(5, epoch),
      imageryEpoch: flags & 16 ? m.number(7, bulk.number(5)) : undefined,
      availableTextureFormats: m.number(8, bulk.number(6, 33)),
      metersPerTexel: m.number(4, resolutions[depth - 1] ?? 0),
      hasData: (flags & 8) === 0,
      isLeaf: (flags & 4) !== 0,
    }
    return result
  })
  return { path, epoch, nodes }
}
export class EarthClient {
  private readonly transport: Transport
  private readonly rockTreeUrl: string
  private readonly searchEndpoint: string
  private readonly language: string
  constructor(options: ClientOptions = {}) {
    this.transport = new Transport(options)
    this.rockTreeUrl = endpoint(options.rockTreeUrl ?? 'https://kh.google.com/rt/earth/').replace(
      /\/?$/,
      '/',
    )
    this.searchEndpoint = endpoint(options.searchUrl ?? 'https://www.google.com/earth/rpc/search')
    this.language = options.language ?? 'en'
  }
  clearCache() {
    this.transport.clearCache()
  }
  async getPlanetoid(options: RequestOptions = {}): Promise<PlanetoidMetadata> {
    const p = new Message(
      await this.transport.bytes(`${this.rockTreeUrl}PlanetoidMetadata`, options),
    )
    const root = p.messages(1)[0],
      radius = p.number(2)
    const rootEpoch = root?.number(5, root.number(2)) ?? 0
    if (radius <= 0 || rootEpoch <= 0)
      throw new ProtocolError('Missing planetoid radius/root epoch')
    return {
      radius,
      rootEpoch,
      minTerrainAltitude: p.has(3) ? p.number(3) : undefined,
      maxTerrainAltitude: p.has(4) ? p.number(4) : undefined,
    }
  }
  async getBulk(path: string, epoch: number, options: RequestOptions = {}): Promise<BulkMetadata> {
    pathValue(path, true)
    epochValue(epoch)
    if (path.length % 4) throw new RangeError('Bulk path length must be a multiple of four')
    return decodeBulk(
      await this.transport.bytes(
        `${this.rockTreeUrl}BulkMetadata/pb=!1m2!1s${path}!2u${epoch}`,
        options,
      ),
      path,
      epoch,
    )
  }
  private async resolve(
    path: string,
    rootEpoch: number,
    options: RequestOptions,
    memo: Map<string, Promise<BulkMetadata>>,
  ): Promise<NodeMetadata | undefined> {
    let epoch = rootEpoch
    for (let offset = 0; offset < path.length; offset += 4) {
      const head = path.slice(0, offset),
        key = `${head}:${epoch}`
      let pending = memo.get(key)
      if (!pending) {
        pending = this.getBulk(head, epoch, options)
        memo.set(key, pending)
      }
      const bulk = await pending
      const node = bulk.nodes.find((n) => n.path === path.slice(0, offset + 4))
      if (!node) return
      if (offset + 4 >= path.length) return node
      if (node.isLeaf) return
      epoch = node.bulkMetadataEpoch
    }
  }
  async getNodeMetadata(path: string, options: RequestOptions = {}): Promise<NodeMetadata> {
    pathValue(path)
    const root = await this.getPlanetoid(options)
    const node = await this.resolve(path, root.rootEpoch, options, new Map())
    if (!node) throw new NoDataError(`No metadata for octant ${path}`)
    return node
  }
  async getMesh(
    path: string,
    options: RequestOptions & { metadata?: NodeMetadata; textureFormat?: 1 | 6 } = {},
  ): Promise<MeshTile> {
    pathValue(path)
    const node = options.metadata ?? (await this.getNodeMetadata(path, options))
    if (node.path !== path) throw new RangeError('Metadata path does not match mesh path')
    epochValue(node.epoch)
    if (!node.hasData) throw new NoDataError(`Octant ${path} contains no mesh`)
    const format = options.textureFormat ?? (node.availableTextureFormats & 1 ? 1 : 6)
    if (format !== 1 && format !== 6)
      throw new RangeError('Texture format must be 1 (JPEG) or 6 (CRN-DXT1)')
    let suffix = `!1m2!1s${path}!2u${node.epoch}!2e${format}`
    if (node.imageryEpoch !== undefined) suffix += `!3u${node.imageryEpoch}`
    suffix += '!4b0'
    const bytes = await this.transport.bytes(`${this.rockTreeUrl}NodeData/pb=${suffix}`, options)
    return decodeMeshTile(bytes, path, node.epoch)
  }
  /** Resolve all available altitude branches at one horizontal point, at an exact level. */
  async findNodes(
    point: LatLng,
    options: RequestOptions & { level?: number; maxNodes?: number } = {},
  ): Promise<NodeMetadata[]> {
    const level = options.level ?? 18,
      maxNodes = options.maxNodes ?? 32
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 256)
      throw new RangeError('maxNodes must be 1..256')
    const horizontal = horizontalOctants(point, level),
      planetoid = await this.getPlanetoid(options)
    const memo = new Map<string, Promise<BulkMetadata>>()
    let paths = [`${horizontal[0]}${horizontal[1]}`]
    let found: NodeMetadata[] = []
    for (let depth = 2; depth <= level; depth++) {
      found = []
      for (const path of paths) {
        options.signal?.throwIfAborted()
        const node = await this.resolve(path, planetoid.rootEpoch, options, memo)
        if (node) found.push(node)
      }
      if (found.length > maxNodes)
        throw new NoDataError(`More than ${maxNodes} altitude branches; raise maxNodes explicitly`)
      if (depth < level)
        paths = found
          .filter((n) => !n.isLeaf)
          .flatMap((n) => [n.path + horizontal[depth], n.path + (horizontal[depth] + 4)])
      if (!found.length) break
    }
    return found.filter((n) => n.path.length === level && n.hasData)
  }
  async getMeshesAt(
    point: LatLng,
    options: RequestOptions & { level?: number; maxNodes?: number; textureFormat?: 1 | 6 } = {},
  ): Promise<MeshesAtResult> {
    const nodes = await this.findNodes(point, options),
      tiles: MeshTile[] = []
    if (!nodes.length) throw new NoDataError(`No meshes at requested level ${options.level ?? 18}`)
    // Sequential downloads keep the default request rate bounded.
    for (const node of nodes)
      tiles.push(await this.getMesh(node.path, { ...options, metadata: node }))
    return { requestedLevel: options.level ?? 18, level: options.level ?? 18, nodes, tiles }
  }
  async search(query: string, options: SearchOptions = {}): Promise<SearchResult> {
    const url = searchUrl(this.searchEndpoint, query, options, this.language)
    const bytes = await this.transport.bytes(url, options, false)
    return parseSearch(new TextDecoder().decode(bytes), query, url)
  }
  /** Place-name label anchors for a building query. These are POIs, not per-mesh semantic labels. */
  async getBuildingLabels(options: BuildingLabelOptions): Promise<BuildingLabel[]> {
    if (options.bounds) validateBounds(options.bounds)
    const result = await this.search(options.query, options)
    return result.places
      .filter((p) => !options.bounds || insideBounds(p, options.bounds))
      .map((p) => ({
        text: p.name,
        latitude: p.latitude,
        longitude: p.longitude,
        placeId: p.id,
        address: p.address,
        source: 'earth-search',
      }))
  }
}
