import { transformPositions } from './mesh'
import type { MeshTile } from './types'

export type CoordinateSystem = 'yup' | 'enu' | 'ecef-centered' | 'ecef'

export interface ModelExportOptions {
  /** Output coordinate convention. Defaults to 'yup' (right-handed local East/Up/South). */
  coords?: CoordinateSystem
  /** Optional ECEF origin in metres. Defaults to the first tile's translation. */
  origin?: readonly number[]
  /** Embed or emit JPEG textures when available. Defaults to true. */
  includeTextures?: boolean
}

export interface ObjBundleOptions extends ModelExportOptions {
  /** Referenced MTL file name written in `mtllib`. Defaults to 'model.mtl'. */
  mtlFilename?: string
  /** Filename prefix for extracted texture files. Defaults to 'texture'. */
  texturePrefix?: string
}

export interface ExportedTextureFile {
  filename: string
  data: Uint8Array
  width: number
  height: number
}

export interface ObjBundle {
  obj: string
  mtl: string
  textures: ExportedTextureFile[]
}

function defaultOrigin(tiles: readonly MeshTile[]): readonly number[] {
  const first = tiles[0]
  if (!first) return [0, 0, 0]
  return [
    first.matrixGlobeFromMesh[12],
    first.matrixGlobeFromMesh[13],
    first.matrixGlobeFromMesh[14],
  ]
}

interface LocalBasis {
  east: [number, number, number]
  north: [number, number, number]
  up: [number, number, number]
}

function computeLocalBasis(origin: readonly number[]): LocalBasis | undefined {
  const [x, y, z] = origin
  const r = Math.hypot(x, y, z)
  if (!Number.isFinite(r) || r < 1e-9) return undefined
  const xy = Math.hypot(x, y)
  if (xy < 1e-9) {
    const sign = z >= 0 ? 1 : -1
    return {
      east: [0, 1, 0],
      north: [-sign, 0, 0],
      up: [0, 0, sign],
    }
  }
  const cosLon = x / xy
  const sinLon = y / xy
  const cosLat = xy / r
  const sinLat = z / r
  return {
    east: [-sinLon, cosLon, 0],
    north: [-sinLat * cosLon, -sinLat * sinLon, cosLat],
    up: [cosLat * cosLon, cosLat * sinLon, sinLat],
  }
}

/** Transform local mesh vertices into the requested coordinate system. */
export function transformTilePositions(
  positions: Float32Array,
  matrix: Float64Array,
  options: { coords?: CoordinateSystem; origin?: readonly number[] } = {},
): Float64Array {
  const coords = options.coords ?? 'yup'
  if (coords === 'ecef') return transformPositions(positions, matrix)
  const origin = options.origin ?? [matrix[12], matrix[13], matrix[14]]
  const centered = transformPositions(positions, matrix, origin)
  if (coords === 'ecef-centered') return centered
  const basis = computeLocalBasis(origin)
  if (!basis) return centered
  const out = new Float64Array(centered.length)
  const { east, north, up } = basis
  for (let i = 0; i < centered.length; i += 3) {
    const x = centered[i]
    const y = centered[i + 1]
    const z = centered[i + 2]
    const e = x * east[0] + y * east[1] + z * east[2]
    const n = x * north[0] + y * north[1] + z * north[2]
    const u = x * up[0] + y * up[1] + z * up[2]
    if (coords === 'enu') {
      out[i] = e
      out[i + 1] = n
      out[i + 2] = u
    } else {
      // Right-handed Y-up (glTF convention): +X East, +Y Up, +Z South (-North)
      out[i] = e
      out[i + 1] = u
      out[i + 2] = -n
    }
  }
  return out
}

function getJpegBytes(tile: MeshTile, meshIndex: number): Uint8Array | undefined {
  const texture = tile.meshes[meshIndex]?.textures[0]
  if (!texture || texture.format !== 1 || !texture.data.length) return undefined
  if (texture.data.length === 1) return texture.data[0]
  const total = texture.data.reduce((sum, chunk) => sum + chunk.length, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of texture.data) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

/** Export one or more mesh tiles into a combined Wavefront OBJ + MTL + JPEG texture bundle. */
export function toObjBundle(
  input: MeshTile | readonly MeshTile[],
  options: ObjBundleOptions = {},
): ObjBundle {
  const tiles = Array.isArray(input) ? input : [input]
  const coords = options.coords ?? 'yup'
  const origin = options.origin ?? defaultOrigin(tiles)
  const includeTextures = options.includeTextures ?? true
  const mtlFilename = options.mtlFilename ?? 'model.mtl'
  const texturePrefix = options.texturePrefix ?? 'texture'

  const objLines: string[] = [
    `# @nakasyou/google-earth-internal-api-client (${coords})`,
    `# tiles: ${tiles.map((t) => t.path).join(', ')}`,
  ]
  const mtlLines: string[] = ['# @nakasyou/google-earth-internal-api-client']
  const textures: ExportedTextureFile[] = []

  let hasMaterials = false
  let vertexOffset = 0
  let uvOffset = 0
  const bodyLines: string[] = []

  for (const tile of tiles) {
    for (let meshIndex = 0; meshIndex < tile.meshes.length; meshIndex++) {
      const mesh = tile.meshes[meshIndex]
      const objectName = `tile_${tile.path}_mesh_${meshIndex}`
      bodyLines.push(`o ${objectName}`)

      if (includeTextures) {
        const jpeg = getJpegBytes(tile, meshIndex)
        const tex = mesh.textures[0]
        if (jpeg && tex) {
          hasMaterials = true
          const matName = `mat_${tile.path}_${meshIndex}`
          const filename = `${texturePrefix}_${tile.path}_${meshIndex}.jpg`
          textures.push({ filename, data: jpeg, width: tex.width, height: tex.height })
          mtlLines.push(`newmtl ${matName}`, 'Kd 1 1 1', `map_Kd ${filename}`, '')
          bodyLines.push(`usemtl ${matName}`)
        }
      }

      const xyz = transformTilePositions(mesh.positions, tile.matrixGlobeFromMesh, {
        coords,
        origin,
      })
      for (let i = 0; i < xyz.length; i += 3) {
        bodyLines.push(`v ${xyz[i]} ${xyz[i + 1]} ${xyz[i + 2]}`)
      }
      if (mesh.uv) {
        for (let i = 0; i < mesh.uv.length; i += 2) {
          bodyLines.push(`vt ${mesh.uv[i]} ${mesh.uv[i + 1]}`)
        }
      }
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const face = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]].map((j) =>
          mesh.uv ? `${j + vertexOffset + 1}/${j + uvOffset + 1}` : `${j + vertexOffset + 1}`,
        )
        bodyLines.push(`f ${face.join(' ')}`)
      }
      vertexOffset += mesh.positions.length / 3
      uvOffset += (mesh.uv?.length ?? 0) / 2
    }
  }

  if (hasMaterials) {
    objLines.push(`mtllib ${mtlFilename}`)
  }
  objLines.push(...bodyLines)

  return {
    obj: objLines.join('\n') + '\n',
    mtl: hasMaterials ? mtlLines.join('\n') + '\n' : '',
    textures,
  }
}

function align4(n: number): number {
  return (n + 3) & ~3
}

/** Export one or more mesh tiles into a self-contained binary glTF 2.0 (.glb) buffer. */
export function toGlb(
  input: MeshTile | readonly MeshTile[],
  options: ModelExportOptions = {},
): Uint8Array {
  const tiles = Array.isArray(input) ? input : [input]
  const coords = options.coords ?? 'yup'
  const origin = options.origin ?? defaultOrigin(tiles)
  const includeTextures = options.includeTextures ?? true

  const chunks: Uint8Array[] = []
  let binLength = 0

  const bufferViews: Array<{
    buffer: number
    byteOffset: number
    byteLength: number
    target?: number
  }> = []
  const accessors: Array<{
    bufferView: number
    componentType: number
    count: number
    type: string
    min?: number[]
    max?: number[]
  }> = []
  const images: Array<{ bufferView: number; mimeType: string; name: string }> = []
  const textures: Array<{ sampler: number; source: number }> = []
  const materials: Array<{
    name: string
    pbrMetallicRoughness: {
      baseColorTexture?: { index: number }
      metallicFactor: number
      roughnessFactor: number
    }
  }> = []
  const gltfMeshes: Array<{
    name: string
    primitives: Array<{
      attributes: Record<string, number>
      indices: number
      material?: number
    }>
  }> = []
  const nodes: Array<{ name: string; mesh: number }> = []

  const appendBufferView = (bytes: Uint8Array, target?: number): number => {
    const pad = align4(binLength) - binLength
    if (pad > 0) {
      chunks.push(new Uint8Array(pad))
      binLength += pad
    }
    const byteOffset = binLength
    chunks.push(bytes)
    binLength += bytes.length
    const index = bufferViews.length
    const view: { buffer: number; byteOffset: number; byteLength: number; target?: number } = {
      buffer: 0,
      byteOffset,
      byteLength: bytes.length,
    }
    if (target !== undefined) view.target = target
    bufferViews.push(view)
    return index
  }

  for (const tile of tiles) {
    const primitives: Array<{
      attributes: Record<string, number>
      indices: number
      material?: number
    }> = []

    for (let meshIndex = 0; meshIndex < tile.meshes.length; meshIndex++) {
      const mesh = tile.meshes[meshIndex]
      if (!mesh.indices.length || !mesh.positions.length) continue

      const xyz = transformTilePositions(mesh.positions, tile.matrixGlobeFromMesh, {
        coords,
        origin,
      })
      const posFloat32 = new Float32Array(xyz.length)
      let minX = Infinity,
        minY = Infinity,
        minZ = Infinity
      let maxX = -Infinity,
        maxY = -Infinity,
        maxZ = -Infinity
      for (let i = 0; i < xyz.length; i += 3) {
        const x = xyz[i]
        const y = xyz[i + 1]
        const z = xyz[i + 2]
        posFloat32[i] = x
        posFloat32[i + 1] = y
        posFloat32[i + 2] = z
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (z < minZ) minZ = z
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
        if (z > maxZ) maxZ = z
      }

      const posView = appendBufferView(
        new Uint8Array(posFloat32.buffer, posFloat32.byteOffset, posFloat32.byteLength),
        34962, // ARRAY_BUFFER
      )
      const posAccessor = accessors.length
      accessors.push({
        bufferView: posView,
        componentType: 5126, // FLOAT
        count: posFloat32.length / 3,
        type: 'VEC3',
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      })

      const attributes: Record<string, number> = { POSITION: posAccessor }

      if (mesh.uv) {
        const uvFloat32 = new Float32Array(mesh.uv.length)
        for (let i = 0; i < mesh.uv.length; i += 2) {
          uvFloat32[i] = mesh.uv[i]
          // Convert bottom-left UV convention to glTF top-left UV convention.
          uvFloat32[i + 1] = 1 - mesh.uv[i + 1]
        }
        const uvView = appendBufferView(
          new Uint8Array(uvFloat32.buffer, uvFloat32.byteOffset, uvFloat32.byteLength),
          34962,
        )
        const uvAccessor = accessors.length
        accessors.push({
          bufferView: uvView,
          componentType: 5126,
          count: uvFloat32.length / 2,
          type: 'VEC2',
        })
        attributes.TEXCOORD_0 = uvAccessor
      }

      const vertexCount = posFloat32.length / 3
      let indexAccessor: number
      if (vertexCount <= 65535) {
        const idx16 = Uint16Array.from(mesh.indices)
        const idxView = appendBufferView(
          new Uint8Array(idx16.buffer, idx16.byteOffset, idx16.byteLength),
          34963, // ELEMENT_ARRAY_BUFFER
        )
        indexAccessor = accessors.length
        accessors.push({
          bufferView: idxView,
          componentType: 5123, // UNSIGNED_SHORT
          count: idx16.length,
          type: 'SCALAR',
        })
      } else {
        const idx32 = Uint32Array.from(mesh.indices)
        const idxView = appendBufferView(
          new Uint8Array(idx32.buffer, idx32.byteOffset, idx32.byteLength),
          34963,
        )
        indexAccessor = accessors.length
        accessors.push({
          bufferView: idxView,
          componentType: 5125, // UNSIGNED_INT
          count: idx32.length,
          type: 'SCALAR',
        })
      }

      let materialIndex: number | undefined
      if (includeTextures) {
        const jpeg = getJpegBytes(tile, meshIndex)
        if (jpeg) {
          const imgView = appendBufferView(jpeg)
          const imageIndex = images.length
          images.push({
            bufferView: imgView,
            mimeType: 'image/jpeg',
            name: `tile_${tile.path}_${meshIndex}`,
          })
          const textureIndex = textures.length
          textures.push({ sampler: 0, source: imageIndex })
          materialIndex = materials.length
          materials.push({
            name: `mat_${tile.path}_${meshIndex}`,
            pbrMetallicRoughness: {
              baseColorTexture: { index: textureIndex },
              metallicFactor: 0,
              roughnessFactor: 1,
            },
          })
        }
      }

      const primitive: {
        attributes: Record<string, number>
        indices: number
        material?: number
      } = { attributes, indices: indexAccessor }
      if (materialIndex !== undefined) primitive.material = materialIndex
      primitives.push(primitive)
    }

    if (primitives.length) {
      const gltfMeshIndex = gltfMeshes.length
      gltfMeshes.push({ name: `tile_${tile.path}`, primitives })
      nodes.push({ name: `tile_${tile.path}`, mesh: gltfMeshIndex })
    }
  }

  const binPad = align4(binLength) - binLength
  if (binPad > 0) {
    chunks.push(new Uint8Array(binPad))
    binLength += binPad
  }

  const gltf: Record<string, unknown> = {
    asset: {
      version: '2.0',
      generator: '@nakasyou/google-earth-internal-api-client',
    },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    accessors,
    bufferViews,
  }
  if (binLength > 0) {
    gltf.buffers = [{ byteLength: binLength }]
  }
  if (textures.length > 0) {
    gltf.samplers = [
      {
        magFilter: 9729, // LINEAR
        minFilter: 9987, // LINEAR_MIPMAP_LINEAR
        wrapS: 33071, // CLAMP_TO_EDGE
        wrapT: 33071, // CLAMP_TO_EDGE
      },
    ]
    gltf.images = images
    gltf.textures = textures
    gltf.materials = materials
  }

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf))
  const jsonPaddedLen = align4(jsonRaw.length)
  const hasBin = binLength > 0
  const totalLength = 12 + 8 + jsonPaddedLen + (hasBin ? 8 + binLength : 0)

  const glb = new Uint8Array(totalLength)
  const view = new DataView(glb.buffer)

  // GLB Header
  view.setUint32(0, 0x46546c67, true) // 'glTF'
  view.setUint32(4, 2, true) // version 2
  view.setUint32(8, totalLength, true)

  // JSON Chunk
  view.setUint32(12, jsonPaddedLen, true)
  view.setUint32(16, 0x4e4f534a, true) // 'JSON'
  glb.set(jsonRaw, 20)
  for (let i = jsonRaw.length; i < jsonPaddedLen; i++) {
    glb[20 + i] = 0x20 // space padding
  }

  // BIN Chunk
  if (hasBin) {
    const binHeaderOffset = 20 + jsonPaddedLen
    view.setUint32(binHeaderOffset, binLength, true)
    view.setUint32(binHeaderOffset + 4, 0x004e4942, true) // 'BIN\0'
    let offset = binHeaderOffset + 8
    for (const chunk of chunks) {
      glb.set(chunk, offset)
      offset += chunk.length
    }
  }

  return glb
}
