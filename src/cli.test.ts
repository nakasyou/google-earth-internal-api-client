import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runCli } from './cli'
import { EarthClient, toGlb, toObjBundle, transformTilePositions } from './index'
import type { MeshTile } from './types'

const SAMPLE_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9])

function makeTile(tilePath = '315'): MeshTile {
  return {
    path: tilePath,
    epoch: 1014,
    // Origin near equator/prime meridian (x=6371000, y=0, z=0) so local East=+Y, North=+Z, Up=+X
    matrixGlobeFromMesh: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 6371000, 0, 0, 1]),
    copyrightIds: [7],
    meshes: [
      {
        positions: Float32Array.from([0, 0, 0, 0, 2, 0, 0, 0, 3, 4, 0, 0]),
        indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
        uv: Float32Array.from([0, 0.25, 1, 0.25, 0, 0.75, 1, 0.75]),
        layerBounds: Uint32Array.from([0, 4, 4, 4, 4, 4, 4, 4, 4, 4]),
        triangleStrip: Uint32Array.from([0, 1, 2, 3]),
        textures: [{ format: 1, width: 256, height: 256, data: [SAMPLE_JPEG] }],
      },
    ],
  }
}

describe('3D model exporters', () => {
  test('transformTilePositions maps ECEF to ENU and right-handed Y-up', () => {
    const tile = makeTile()
    const enu = transformTilePositions(tile.meshes[0].positions, tile.matrixGlobeFromMesh, {
      coords: 'enu',
    })
    // At (6371000, 0, 0): local East = +Y_ecef, North = +Z_ecef, Up = +X_ecef
    // Vertex 1 is (0, 2, 0) -> East=2, North=0, Up=0
    expect(enu[3]).toBeCloseTo(2)
    expect(enu[4]).toBeCloseTo(0)
    expect(enu[5]).toBeCloseTo(0)
    // Vertex 2 is (0, 0, 3) -> East=0, North=3, Up=0
    expect(enu[6]).toBeCloseTo(0)
    expect(enu[7]).toBeCloseTo(3)
    expect(enu[8]).toBeCloseTo(0)
    // Vertex 3 is (4, 0, 0) -> East=0, North=0, Up=4
    expect(enu[9]).toBeCloseTo(0)
    expect(enu[10]).toBeCloseTo(0)
    expect(enu[11]).toBeCloseTo(4)

    const yup = transformTilePositions(tile.meshes[0].positions, tile.matrixGlobeFromMesh, {
      coords: 'yup',
    })
    // Right-handed Y-up: +X=East, +Y=Up, +Z=-North
    expect(yup[6]).toBeCloseTo(0)
    expect(yup[7]).toBeCloseTo(0)
    expect(yup[8]).toBeCloseTo(-3)
    expect(yup[9]).toBeCloseTo(0)
    expect(yup[10]).toBeCloseTo(4)
    expect(yup[11]).toBeCloseTo(0)
  })

  test('toGlb writes valid glTF 2.0 binary with flipped V UVs and embedded JPEG', () => {
    const glb = toGlb([makeTile()], { coords: 'yup' })
    const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67) // 'glTF'
    expect(view.getUint32(4, true)).toBe(2)
    expect(view.getUint32(8, true)).toBe(glb.byteLength)

    const jsonLen = view.getUint32(12, true)
    expect(view.getUint32(16, true)).toBe(0x4e4f534a) // 'JSON'
    const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)))
    expect(json.asset.version).toBe('2.0')
    expect(json.nodes).toHaveLength(1)
    expect(json.meshes[0].primitives[0].attributes.POSITION).toBe(0)
    expect(json.meshes[0].primitives[0].attributes.TEXCOORD_0).toBe(1)
    expect(json.images).toHaveLength(1)
    expect(json.images[0].mimeType).toBe('image/jpeg')
    expect(json.materials[0].pbrMetallicRoughness.baseColorTexture.index).toBe(0)

    const binHeader = 20 + jsonLen
    const binLen = view.getUint32(binHeader, true)
    expect(view.getUint32(binHeader + 4, true)).toBe(0x004e4942) // 'BIN\0'
    const bin = glb.subarray(binHeader + 8, binHeader + 8 + binLen)

    // Verify UV V coordinate was flipped (1 - 0.25 = 0.75)
    const uvView = json.bufferViews[json.accessors[1].bufferView]
    const uvFloats = new Float32Array(bin.buffer, bin.byteOffset + uvView.byteOffset, 8)
    expect(uvFloats[0]).toBeCloseTo(0)
    expect(uvFloats[1]).toBeCloseTo(0.75)

    // Verify embedded JPEG signature
    const imgView = json.bufferViews[json.images[0].bufferView]
    const imgBytes = bin.subarray(imgView.byteOffset, imgView.byteOffset + imgView.byteLength)
    expect([...imgBytes]).toEqual([...SAMPLE_JPEG])
  })

  test('toObjBundle produces OBJ, MTL, and extracted JPEG textures', () => {
    const bundle = toObjBundle([makeTile('315')], {
      coords: 'enu',
      mtlFilename: 'custom.mtl',
      texturePrefix: 'tex',
    })
    expect(bundle.obj).toContain('mtllib custom.mtl')
    expect(bundle.obj).toContain('usemtl mat_315_0')
    expect(bundle.mtl).toContain('map_Kd tex_315_0.jpg')
    expect(bundle.textures).toHaveLength(1)
    expect(bundle.textures[0].filename).toBe('tex_315_0.jpg')
    expect([...bundle.textures[0].data]).toEqual([...SAMPLE_JPEG])
  })
})

function mockClient(): EarthClient {
  const tile = makeTile('315')
  const node = {
    path: '315',
    flags: 4,
    epoch: 1014,
    bulkMetadataEpoch: 1014,
    availableTextureFormats: 1,
    metersPerTexel: 0.5,
    hasData: true,
    isLeaf: true,
  }
  const client = new EarthClient()
  client.getPlanetoid = async () => ({ radius: 6371010, rootEpoch: 1014 })
  client.getBulk = async (bulkPath, epoch) => ({ path: bulkPath, epoch, nodes: [node] })
  client.getNodeMetadata = async () => node
  client.findNodes = async () => [node]
  client.getMesh = async () => tile
  client.getMeshesAt = async () => ({
    requestedLevel: 18,
    level: 18,
    nodes: [node],
    tiles: [tile],
  })
  client.search = async (query) => ({
    query,
    places: [
      {
        name: 'Tokyo Tower',
        latitude: 35.65858,
        longitude: 139.74543,
        address: 'Minato, Tokyo',
      },
    ],
    moreAvailable: false,
    sourceUrl: 'https://example.test/search',
  })
  client.getBuildingLabels = async () => [
    {
      text: 'Tokyo Tower',
      latitude: 35.65858,
      longitude: 139.74543,
      address: 'Minato, Tokyo',
      source: 'earth-search',
    },
  ]
  return client
}

describe('CLI', () => {
  test('prints help and version', async () => {
    let out = ''
    expect(await runCli(['--help'], { stdout: (s) => (out += s) })).toBe(0)
    expect(out).toContain('google-earth - CLI')

    out = ''
    expect(await runCli(['--version'], { stdout: (s) => (out += s), version: '1.2.3' })).toBe(0)
    expect(out.trim()).toBe('1.2.3')
  })

  test('runs planetoid, search, labels, nodes, node, bulk commands', async () => {
    const createClient = () => mockClient()
    const run = async (args: string[]) => {
      let stdout = ''
      let stderr = ''
      const code = await runCli(args, {
        stdout: (s) => (stdout += s),
        stderr: (s) => (stderr += s),
        createClient,
      })
      return { code, stdout, stderr }
    }

    const p = await run(['planetoid', '--json'])
    expect(p.code).toBe(0)
    expect(JSON.parse(p.stdout).rootEpoch).toBe(1014)

    const s = await run(['search', 'Tokyo Tower'])
    expect(s.code).toBe(0)
    expect(s.stdout).toContain('Tokyo Tower')

    const l = await run([
      'labels',
      'Tokyo Tower',
      '--bounds',
      '35.65,139.73,35.67,139.76',
      '--json',
    ])
    expect(l.code).toBe(0)
    expect(JSON.parse(l.stdout)[0].text).toBe('Tokyo Tower')

    const ns = await run(['nodes', 'Tokyo Tower', '--level', '18'])
    expect(ns.code).toBe(0)
    expect(ns.stdout).toContain('315')

    const n = await run(['node', '315'])
    expect(n.code).toBe(0)
    expect(n.stdout).toContain('Epoch:            1014')

    const b = await run(['bulk', ''])
    expect(b.code).toBe(0)
    expect(b.stdout).toContain('1 nodes')
  })

  test('downloads GLB and OBJ+MTL+JPEG files to disk', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'earth-cli-test-'))
    try {
      let out = ''
      const codeGlb = await runCli(['download', 'Tokyo Tower', '-o', 'tower.glb', '--json'], {
        cwd: tmp,
        stdout: (s) => (out += s),
        createClient: () => mockClient(),
      })
      expect(codeGlb).toBe(0)
      const glbSummary = JSON.parse(out)
      expect(glbSummary.format).toBe('glb')
      expect(glbSummary.vertices).toBe(4)
      expect(glbSummary.triangles).toBe(2)
      const glbBytes = await readFile(path.join(tmp, 'tower.glb'))
      expect(glbBytes.subarray(0, 4).toString('ascii')).toBe('glTF')

      out = ''
      const codeObj = await runCli(
        ['dl', '--path', '315', '-f', 'obj', '-o', 'obj-out', '--json'],
        {
          cwd: tmp,
          stdout: (s) => (out += s),
          createClient: () => mockClient(),
        },
      )
      expect(codeObj).toBe(0)
      const objSummary = JSON.parse(out)
      expect(objSummary.format).toBe('obj')
      expect(objSummary.files.some((f: string) => f.endsWith('.obj'))).toBe(true)
      expect(objSummary.files.some((f: string) => f.endsWith('.mtl'))).toBe(true)
      expect(objSummary.files.some((f: string) => f.endsWith('.jpg'))).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('returns exit code 1 on invalid flags or unknown commands', async () => {
    let err = ''
    expect(await runCli(['--unknown'], { stderr: (s) => (err += s) })).toBe(1)
    expect(err).toContain('Unknown flag')

    err = ''
    expect(await runCli(['nope'], { stderr: (s) => (err += s) })).toBe(1)
    expect(err).toContain('Unknown command')
  })
})
