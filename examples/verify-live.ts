import { mkdir, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { EarthClient, transformPositions, toObj } from '../src/index'

const dir = new URL('../artifacts/', import.meta.url)
await mkdir(dir, { recursive: true })
const requests: { url: string; status: number }[] = []
const sdk = new EarthClient({
  language: 'ja',
  fetch: async (input, init) => {
    const response = await fetch(input, init)
    requests.push({ url: String(input), status: response.status })
    console.log(response.status, String(input))
    return response
  },
})
const planetoid = await sdk.getPlanetoid()
assert(planetoid.radius > 6e6 && planetoid.radius < 7e6)
console.log('planetoid', planetoid)
const search = await sdk.search('東京タワー')
assert(search.places.some((p) => p.name.includes('東京タワー')))
const tower = search.places.find((p) => p.name.includes('東京タワー'))!
assert(Math.abs(tower.latitude - 35.6586) < 0.01 && Math.abs(tower.longitude - 139.7454) < 0.01)
const labels = await sdk.getBuildingLabels({
  query: '東京タワー',
  bounds: { north: 35.67, south: 35.65, east: 139.76, west: 139.73 },
})
assert(labels.length > 0)
console.log('labels', labels)
const result = await sdk.getMeshesAt(tower, { level: 18, textureFormat: 1 })
let vertices = 0,
  triangles = 0
for (const tile of result.tiles)
  for (const mesh of tile.meshes) {
    vertices += mesh.positions.length / 3
    triangles += mesh.indices.length / 3
    assert(mesh.indices.every((i) => i < mesh.positions.length / 3))
    const xyz = transformPositions(mesh.positions, tile.matrixGlobeFromMesh)
    assert(xyz.every(Number.isFinite))
    assert(Math.hypot(...xyz.slice(0, 3)) > 6e6)
    if (mesh.uv) assert.equal(mesh.uv.length, (mesh.positions.length / 3) * 2)
  }
assert(vertices > 0 && triangles > 0)
const tile = result.tiles[0]
const origin = Array.from(tile.matrixGlobeFromMesh.slice(12, 15))
const exportedFiles: string[] = []
for (const current of result.tiles) {
  let obj = toObj(current, { origin })
  const materials: string[] = []
  for (let i = 0; i < current.meshes.length; i++) {
    const texture = current.meshes[i].textures[0]
    if (!texture) continue
    assert.equal(texture.format, 1)
    assert.equal(texture.data.length, 1)
    const jpeg = texture.data[0]
    assert.equal(jpeg[0], 0xff)
    assert.equal(jpeg[1], 0xd8)
    const filename = `${current.path}-${i}.jpg`
    await writeFile(new URL(filename, dir), jpeg)
    exportedFiles.push(filename)
    materials.push(`newmtl mesh_${i}\nKd 1 1 1\nmap_Kd ${filename}\n`)
    obj = obj.replace(`o mesh_${i}\n`, `o mesh_${i}\nusemtl mesh_${i}\n`)
  }
  const materialFile = `${current.path}.mtl`,
    objectFile = `${current.path}.obj`
  await writeFile(new URL(materialFile, dir), materials.join('\n'))
  await writeFile(new URL(objectFile, dir), `mtllib ${materialFile}\n${obj}`)
  exportedFiles.push(materialFile, objectFile)
}
const report = {
  checkedAt: new Date().toISOString(),
  authenticated: false,
  planetoid,
  search,
  labels,
  geometry: {
    level: result.level,
    paths: result.tiles.map((t) => t.path),
    vertices,
    triangles,
    origin,
    textures: result.tiles.flatMap((t) =>
      t.meshes.flatMap((m) =>
        m.textures.map((tx) => ({
          format: tx.format,
          width: tx.width,
          height: tx.height,
          bytes: tx.data.reduce((sum, b) => sum + b.length, 0),
        })),
      ),
    ),
  },
  exportedFiles,
  requests,
}
await writeFile(new URL('live-verification.json', dir), JSON.stringify(report, null, 2))
console.log(
  JSON.stringify(
    { vertices, triangles, paths: report.geometry.paths, requests: requests.length },
    null,
    2,
  ),
)
