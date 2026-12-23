import { describe, expect, test } from 'bun:test'
import {
  EarthClient,
  HttpError,
  NoDataError,
  ProtocolError,
  decodeMeshTile,
  toObj,
  transformPositions,
  triangleStripToTriangles,
} from './index'
import { horizontalOctants, insideBounds } from './geo'
import { Message } from './wire'
import { parseSearch } from './search'

function concat(...bytes: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0))
  let offset = 0
  for (const b of bytes) {
    out.set(b, offset)
    offset += b.length
  }
  return out
}
function varint(value: number): Uint8Array {
  const values: number[] = []
  do {
    const byte = value % 128
    value = Math.floor(value / 128)
    values.push(byte + (value ? 128 : 0))
  } while (value)
  return Uint8Array.from(values)
}
const num = (id: number, value: number) => concat(varint(id * 8), varint(value))
const data = (id: number, value: Uint8Array) =>
  concat(varint(id * 8 + 2), varint(value.length), value)
const str = (id: number, value: string) => data(id, new TextEncoder().encode(value))
function floats(values: number[], size: 4 | 8): Uint8Array {
  const b = new Uint8Array(values.length * size),
    v = new DataView(b.buffer)
  values.forEach((n, i) =>
    size === 4 ? v.setFloat32(i * size, n, true) : v.setFloat64(i * size, n, true),
  )
  return b
}
const matrix = [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 10, 20, 30, 1]
const key = (path: string) => concat(str(1, path), num(2, 1014))
function fixtureMesh(
  indices = Uint8Array.from([4, 0, 0, 0, 0]),
  layerData = Uint8Array.from([8, 4, 0, 0, 0, 0, 0, 0, 0]),
) {
  // Four local vertices: (0,0,0), (1,0,0), (0,1,0), (1,1,0).
  const positions = Uint8Array.from([0, 1, 255, 1, 0, 0, 1, 0, 0, 0, 0, 0])
  const uv = Uint8Array.from([255, 0, 255, 0, 0, 255, 1, 255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const mesh = concat(data(1, positions), data(3, indices), data(7, uv), data(8, layerData))
  return concat(data(1, floats(matrix, 8)), data(2, mesh), num(3, 7), data(4, key('315')))
}
function pathFlags(path: string, flags = 0) {
  return (
    path.length -
    1 +
    [...path].reduce((n, char, i) => n + Number(char) * 2 ** (2 + i * 3), 0) +
    flags * 2 ** (2 + path.length * 3)
  )
}
const planetoid = concat(data(1, num(5, 1014)), varint(2 * 8 + 5), floats([6371010], 4))
const bulk = concat(
  data(2, key('')),
  ...[
    ['31', 8],
    ['311', 12],
    ['315', 4],
  ].map(([path, flags]) => data(1, num(1, pathFlags(String(path), Number(flags))))),
)
const response = (b: Uint8Array) => new Response(b as BodyInit)
const xml = `<?xml version="1.0"?><RootElement><omnibox_content more_place_cards_available="false"><canonical_query>東京タワー</canonical_query><omnibox_entry><place_card><title>東京タワー &amp; 周辺</title><lat_lng lat="35.6585805" lng="139.7454329"/><feature_id>tower-id</feature_id><address_line>Tokyo</address_line><address_line>Minato</address_line><authority_page_link><url>/url?q=https%3A%2F%2Fexample.com%2F</url></authority_page_link></place_card></omnibox_entry></omnibox_content></RootElement>`

describe('binary decoder', () => {
  test('decodes vertex deltas, winding, UV and layer ranges', () => {
    const tile = decodeMeshTile(fixtureMesh(), '315', 1014),
      m = tile.meshes[0]
    expect([...m.positions]).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0])
    expect([...m.indices]).toEqual([0, 1, 2, 2, 1, 3])
    expect(m.uv?.length).toBe(8)
    expect(m.uv![0]).toBeCloseTo(0.5 / 256)
    expect(m.uv![1]).toBeCloseTo(1 - 0.5 / 256)
    expect([...m.layerBounds]).toEqual([0, 4, 4, 4, 4, 4, 4, 4, 4, 4])
    expect(tile.copyrightIds).toEqual([7])
  })
  test('decodes truncated layer/octant counts not padded to a multiple of 8', () => {
    const partial = decodeMeshTile(
      fixtureMesh(undefined, Uint8Array.from([3, 1, 0, 3])),
      '315',
      1014,
    )
    expect([...partial.meshes[0].layerBounds]).toEqual([0, 4, 4, 4, 4, 4, 4, 4, 4, 4])
    const multiLayer = decodeMeshTile(
      fixtureMesh(undefined, Uint8Array.from([10, 1, 0, 0, 0, 0, 0, 0, 0, 2, 1])),
      '315',
      1014,
    )
    expect([...multiLayer.meshes[0].layerBounds]).toEqual([0, 1, 4, 4, 4, 4, 4, 4, 4, 4])
  })
  test('handles subarray byte offsets correctly', () => {
    const fixture = fixtureMesh(),
      padded = concat(new Uint8Array(17), fixture)
    expect(decodeMeshTile(padded.subarray(17), '315', 1014).matrixGlobeFromMesh[12]).toBe(10)
  })
  test('rejects bad matrix, mismatched keys, truncated streams and out-of-bounds indices', () => {
    expect(() => decodeMeshTile(new Uint8Array(), '315', 1014)).toThrow(ProtocolError)
    expect(() => decodeMeshTile(fixtureMesh(), '314', 1014)).toThrow(ProtocolError)
    expect(() => decodeMeshTile(fixtureMesh(Uint8Array.from([4, 0])), '315', 1014)).toThrow(
      ProtocolError,
    )
    expect(() =>
      decodeMeshTile(fixtureMesh(Uint8Array.from([4, 1, 0, 0, 0])), '315', 1014),
    ).toThrow(ProtocolError)
  })
  test('omits degenerate triangles while preserving strip parity', () => {
    expect([...triangleStripToTriangles(Uint32Array.from([0, 1, 2, 2, 3, 4]))]).toEqual([
      0, 1, 2, 3, 2, 4,
    ])
  })
  test('applies the column-major transform and local origin', () => {
    expect([
      ...transformPositions(Float32Array.from([1, 2, 3]), Float64Array.from(matrix)),
    ]).toEqual([12, 26, 42])
    expect([
      ...transformPositions(Float32Array.from([1, 2, 3]), Float64Array.from(matrix), [10, 20, 30]),
    ]).toEqual([2, 6, 12])
  })
  test('exports valid 1-based OBJ faces', () => {
    const obj = toObj(decodeMeshTile(fixtureMesh(), '315', 1014))
    expect(obj).toContain('v 10 20 30')
    expect(obj).toContain('f 1/1 2/2 3/3')
    expect(obj).toContain('f 3/3 2/2 4/4')
  })
  test('accepts packed/unpacked uints and skips unused fields', () => {
    const message = new Message(
      concat(num(3, 1), data(3, concat(varint(2), varint(300))), str(99, 'unknown')),
    )
    expect(message.numbers(3, 'uint')).toEqual([1, 2, 300])
  })
  test('rejects invalid wire, oversized lengths and unterminated varints', () => {
    for (const b of [[0], [15], [10, 100, 0], [128]])
      expect(() => new Message(Uint8Array.from(b))).toThrow(ProtocolError)
  })
})
describe('search and labels', () => {
  test('parses a single XML place, Unicode, entities and redirect website', () => {
    const result = parseSearch(xml, 'tower', 'https://example.com')
    expect(result.places[0]).toMatchObject({
      name: '東京タワー & 周辺',
      latitude: 35.6585805,
      address: 'Tokyo, Minato',
      website: 'https://example.com/',
    })
    expect(result.moreAvailable).toBe(false)
  })
  test('normalizes multiple entries and deduplicates feature IDs', () => {
    const entry = xml.match(/<omnibox_entry>.*<\/omnibox_entry>/)![0]
    expect(parseSearch(xml.replace(entry, entry + entry), 'tower', '').places).toHaveLength(1)
  })
  test('accepts empty search results but rejects HTML and invalid XML', () => {
    expect(parseSearch('<RootElement><omnibox_content/></RootElement>', '', '').places).toEqual([])
    for (const invalid of ['<html>error</html>', '<RootElement>', '<!DOCTYPE x><RootElement/>'])
      expect(() => parseSearch(invalid, '', '')).toThrow(ProtocolError)
  })
  test('never silently accepts missing/invalid place coordinates', () => {
    expect(() => parseSearch(xml.replace('35.6585805', 'NaN'), '', '')).toThrow(ProtocolError)
    expect(() =>
      parseSearch(xml.replace('<lat_lng lat="35.6585805" lng="139.7454329"/>', ''), '', ''),
    ).toThrow(ProtocolError)
  })
  test('URL-encodes query text and returns filtered label anchors', async () => {
    let requested = ''
    const sdk = new EarthClient({
      fetch: async (url) => {
        requested = String(url)
        return new Response(xml)
      },
    })
    const result = await sdk.getBuildingLabels({
      query: '東京 & ?=x',
      bounds: { north: 36, south: 35, east: 140, west: 139 },
    })
    expect(new URL(requested).searchParams.get('q')).toBe('東京 & ?=x')
    expect(new URL(requested).searchParams.get('output')).toBe('xml')
    expect(result[0]).toMatchObject({ source: 'earth-search', placeId: 'tower-id' })
    expect(
      await sdk.getBuildingLabels({
        query: 'tower',
        bounds: { north: 1, south: 0, east: 1, west: 0 },
      }),
    ).toEqual([])
  })
})
describe('transport and traversal', () => {
  test('resolves both altitude branches through no-data parents and downloads actual geometry', async () => {
    let requests = 0
    const sdk = new EarthClient({
      fetch: async (url, init) => {
        requests++
        expect(init?.credentials).toBe('omit')
        const u = String(url)
        return response(
          u.includes('PlanetoidMetadata')
            ? planetoid
            : u.includes('BulkMetadata')
              ? bulk
              : fixtureMesh(),
        )
      },
    })
    const result = await sdk.getMeshesAt({ latitude: 35.65, longitude: 139.74 }, { level: 3 })
    expect(result.nodes.map((n) => n.path)).toEqual(['315'])
    expect(result.tiles[0].meshes[0].indices.length).toBe(6)
    expect(requests).toBe(3)
    await sdk.getPlanetoid()
    expect(requests).toBe(3)
    sdk.clearCache()
    await sdk.getPlanetoid()
    expect(requests).toBe(4)
  })
  test('reports no data without inventing lower-detail meshes', async () => {
    const sdk = new EarthClient({
      fetch: async (u) => response(String(u).includes('Planetoid') ? planetoid : bulk),
    })
    expect(await sdk.findNodes({ latitude: 35, longitude: 139 }, { level: 4 })).toEqual([])
    await expect(
      sdk.getMeshesAt({ latitude: 35, longitude: 139 }, { level: 4 }),
    ).rejects.toBeInstanceOf(NoDataError)
  })
  test('exposes HTTP status and does not retry/cache failures', async () => {
    let count = 0
    const sdk = new EarthClient({
      fetch: async () => {
        count++
        return new Response('unavailable', { status: 503 })
      },
    })
    await expect(sdk.getPlanetoid()).rejects.toBeInstanceOf(HttpError)
    await expect(sdk.getPlanetoid()).rejects.toMatchObject({ status: 503 })
    expect(count).toBe(2)
  })
  test('enforces response size with and without Content-Length', async () => {
    for (const headers of [new Headers({ 'content-length': '100' }), new Headers()]) {
      const sdk = new EarthClient({
        maxResponseBytes: 5,
        fetch: async () => new Response(new Uint8Array(100), { headers }),
      })
      await expect(sdk.getPlanetoid()).rejects.toBeInstanceOf(ProtocolError)
    }
  })
  test('honors cancellation before network/cache access', async () => {
    let count = 0
    const sdk = new EarthClient({
      fetch: async () => {
        count++
        return response(planetoid)
      },
    })
    await sdk.getPlanetoid()
    await expect(
      sdk.getPlanetoid({ signal: AbortSignal.abort(new Error('cancelled')) }),
    ).rejects.toThrow('cancelled')
    expect(count).toBe(1)
  })
  test('propagates timeout while waiting for headers', async () => {
    const sdk = new EarthClient({
      timeoutMs: 5,
      fetch: (_u, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
            once: true,
          })
        }),
    })
    await expect(sdk.getPlanetoid()).rejects.toMatchObject({ name: 'TimeoutError' })
  })
  test('rejects invalid inputs before network', async () => {
    const sdk = new EarthClient({
      fetch: async () => {
        throw new Error('should not run')
      },
    })
    await expect(sdk.search('')).rejects.toBeInstanceOf(RangeError)
    await expect(sdk.getMesh('../x')).rejects.toBeInstanceOf(RangeError)
    await expect(sdk.getBulk('315', 1)).rejects.toBeInstanceOf(RangeError)
    await expect(sdk.findNodes({ latitude: NaN, longitude: 0 })).rejects.toBeInstanceOf(RangeError)
    expect(() => new EarthClient({ timeoutMs: -1 })).toThrow(RangeError)
  })
})
describe('geographic boundaries', () => {
  test('handles poles and equivalent antimeridian longitudes', () => {
    expect(horizontalOctants({ latitude: 90, longitude: 0 }, 4)).toHaveLength(4)
    expect(horizontalOctants({ latitude: -90, longitude: 180 }, 5)).toEqual(
      horizontalOctants({ latitude: -90, longitude: -180 }, 5),
    )
    const bounds = { north: 10, south: -10, west: 170, east: -170 }
    expect(insideBounds({ latitude: 0, longitude: 179 }, bounds)).toBe(true)
    expect(insideBounds({ latitude: 0, longitude: 0 }, bounds)).toBe(false)
  })
})
