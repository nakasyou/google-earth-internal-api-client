import { ProtocolError } from './errors'
import { Message, Reader } from './wire'
import type { Mesh, MeshTile, Texture } from './types'

function stripIndices(bytes: Uint8Array, vertexCount: number): Uint32Array {
  if (!bytes.length) throw new ProtocolError('Mesh has no index stream')
  const r = new Reader(bytes),
    count = r.varint()
  if (count > r.remaining) throw new ProtocolError('Invalid index count')
  const strip = new Uint32Array(count)
  let next = 0
  for (let i = 0; i < count; i++) {
    const delta = r.varint(),
      index = next - delta
    if (index < 0 || index >= vertexCount) throw new ProtocolError('Mesh index is out of bounds')
    strip[i] = index
    if (delta === 0) next++
  }
  if (r.remaining) throw new ProtocolError('Trailing index data')
  return strip
}
export function triangleStripToTriangles(strip: Uint32Array, end = strip.length): Uint32Array {
  if (!Number.isInteger(end) || end < 0 || end > strip.length)
    throw new RangeError('Invalid strip end')
  const result: number[] = []
  for (let i = 2; i < end; i++) {
    const a = strip[i - 2],
      b = strip[i - 1],
      c = strip[i]
    if (a === b || b === c || a === c) continue
    result.push(...(i % 2 === 0 ? [a, b, c] : [b, a, c]))
  }
  return Uint32Array.from(result)
}
function layers(bytes: Uint8Array, stripLength: number): Uint32Array {
  const bounds = new Uint32Array(10)
  if (!bytes.length) {
    bounds.fill(stripLength, 1)
    return bounds
  }
  const r = new Reader(bytes),
    count = r.varint()
  if (count > 72 || count % 8 !== 0) throw new ProtocolError('Invalid layer/octant group count')
  let total = 0
  for (let i = 0; i < count; i++) {
    if (i % 8 === 0) bounds[i / 8] = total
    total += r.varint()
    if (total > stripLength) throw new ProtocolError('Layer range exceeds index stream')
  }
  bounds.fill(total, count / 8)
  if (r.remaining || total !== stripLength)
    throw new ProtocolError('Layer ranges do not cover the index stream')
  return bounds
}
function texture(m: Message): Texture {
  const width = m.number(3, 256),
    height = m.number(4, 256)
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1)
    throw new ProtocolError('Invalid texture dimensions')
  return { format: m.number(2, 1), width, height, data: m.chunks(1) }
}
function mesh(m: Message): Mesh {
  const packed = m.bytes(1)
  if (packed.length % 3 || packed.length === 0)
    throw new ProtocolError('Invalid packed vertex data')
  const count = packed.length / 3,
    positions = new Float32Array(packed.length)
  for (let axis = 0; axis < 3; axis++) {
    let previous = 0
    for (let i = 0; i < count; i++) {
      previous = (previous + packed[axis * count + i]) % 256
      positions[i * 3 + axis] = previous
    }
  }
  const triangleStrip = stripIndices(m.bytes(3), count)
  const layerBounds = layers(m.bytes(8), triangleStrip.length)
  let uv: Float32Array | undefined
  const coords = m.bytes(7)
  if (coords.length) {
    if (coords.length !== 4 + count * 4) throw new ProtocolError('UV and vertex counts differ')
    const view = new DataView(coords.buffer, coords.byteOffset, coords.byteLength)
    const modU = view.getUint16(0, true) + 1,
      modV = view.getUint16(2, true) + 1
    const transform = m.numbers(10, 'float')
    if (transform.length && transform.length !== 4) throw new ProtocolError('Invalid UV transform')
    const [offsetU, offsetV, scaleU, scaleV] = transform.length
      ? transform
      : [0.5, 0.5, 1 / modU, 1 / modV]
    let u = 0,
      v = 0
    uv = new Float32Array(count * 2)
    for (let i = 0; i < count; i++) {
      u = (u + coords[4 + i] + coords[4 + count * 2 + i] * 256) % modU
      v = (v + coords[4 + count + i] + coords[4 + count * 3 + i] * 256) % modV
      uv[i * 2] = (u + offsetU) * scaleU
      uv[i * 2 + 1] = 1 - (v + offsetV) * scaleV
    }
  } else if (m.has(2)) {
    throw new ProtocolError('Legacy texture_coords encoding is not supported')
  }
  return {
    positions,
    triangleStrip,
    layerBounds,
    // Layers 0..2: overground plus terrain. Hidden terrain and skirts are excluded.
    indices: triangleStripToTriangles(triangleStrip, layerBounds[3]),
    uv,
    textures: m.messages(6).map(texture),
    meshId: m.has(12) ? m.number(12) : undefined,
  }
}
/** Decode packed RockTree geometry. Water and overlay meshes are not merged into the surface mesh. */
export function decodeMeshTile(bytes: Uint8Array, path: string, epoch: number): MeshTile {
  const m = new Message(bytes),
    matrix = m.numbers(1, 'double')
  if (matrix.length !== 16) throw new ProtocolError('Expected a 4x4 mesh-to-globe matrix')
  const key = m.messages(4)[0]
  if (key && (key.string(1) !== path || key.number(2) !== epoch))
    throw new ProtocolError('NodeData key does not match the request')
  return {
    path,
    epoch,
    matrixGlobeFromMesh: Float64Array.from(matrix),
    meshes: m.messages(2).map(mesh),
    copyrightIds: m.numbers(3, 'uint'),
  }
}
/** Transform to ECEF metres, optionally subtracting an ECEF origin to improve renderer precision. */
export function transformPositions(
  positions: Float32Array,
  matrix: Float64Array,
  origin: readonly number[] = [0, 0, 0],
): Float64Array {
  if (
    positions.length % 3 ||
    matrix.length !== 16 ||
    origin.length !== 3 ||
    ![...matrix, ...origin].every(Number.isFinite)
  )
    throw new RangeError('Invalid position transform')
  const result = new Float64Array(positions.length)
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i],
      y = positions[i + 1],
      z = positions[i + 2]
    for (let axis = 0; axis < 3; axis++)
      result[i + axis] =
        matrix[axis] * x +
        matrix[4 + axis] * y +
        matrix[8 + axis] * z +
        matrix[12 + axis] -
        origin[axis]
  }
  return result
}
/** Export surface geometry and UVs; texture blobs remain available on each mesh. */
export function toObj(tile: MeshTile, options: { origin?: readonly number[] } = {}): string {
  const lines = ['# earth-pro-sdk; ECEF metres', `# copyright IDs: ${tile.copyrightIds.join(', ')}`]
  let vertices = 0,
    texcoords = 0
  tile.meshes.forEach((mesh, index) => {
    lines.push(`o mesh_${index}`)
    const xyz = transformPositions(mesh.positions, tile.matrixGlobeFromMesh, options.origin)
    for (let i = 0; i < xyz.length; i += 3) lines.push(`v ${xyz[i]} ${xyz[i + 1]} ${xyz[i + 2]}`)
    if (mesh.uv)
      for (let i = 0; i < mesh.uv.length; i += 2) lines.push(`vt ${mesh.uv[i]} ${mesh.uv[i + 1]}`)
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const face = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]].map((j) =>
        mesh.uv ? `${j + vertices + 1}/${j + texcoords + 1}` : `${j + vertices + 1}`,
      )
      lines.push(`f ${face.join(' ')}`)
    }
    vertices += mesh.positions.length / 3
    texcoords += (mesh.uv?.length ?? 0) / 2
  })
  return lines.join('\n') + '\n'
}
