import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { EarthClient } from './client'
import { toGlb, toObjBundle, type CoordinateSystem } from './export'
import type { ClientOptions, LatLng, MeshTile, NodeMetadata, Place } from './types'

export interface CliIO {
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  cwd?: string
  version?: string
  createClient?: (options: ClientOptions) => EarthClient
}

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string[]>
  booleans: Set<string>
}

const VALUE_FLAGS = new Set([
  'query',
  'q',
  'lat',
  'lng',
  'lon',
  'path',
  'level',
  'l',
  'max-nodes',
  'format',
  'f',
  'out',
  'o',
  'coords',
  'texture-format',
  'index',
  'lang',
  'region',
  'span-lat',
  'span-lng',
  'bounds',
  'timeout',
  'rocktree-url',
  'search-url',
])

const BOOLEAN_FLAGS = new Set(['help', 'h', 'version', 'v', 'json', 'split', 'no-textures'])

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string[]>()
  const booleans = new Set<string>()

  const addFlag = (name: string, value: string) => {
    const existing = flags.get(name)
    if (existing) existing.push(value)
    else flags.set(name, [value])
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) throw new RangeError(`Flag --${name} does not accept a value`)
        booleans.add(name)
      } else if (VALUE_FLAGS.has(name)) {
        const value = eq === -1 ? argv[++i] : arg.slice(eq + 1)
        if (value === undefined) throw new RangeError(`Flag --${name} requires a value`)
        addFlag(name, value)
      } else {
        throw new RangeError(`Unknown flag: --${name}`)
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1 && !/^-\d/.test(arg)) {
      const name = arg.slice(1)
      if (BOOLEAN_FLAGS.has(name)) {
        booleans.add(name)
      } else if (VALUE_FLAGS.has(name)) {
        const value = argv[++i]
        if (value === undefined) throw new RangeError(`Flag -${name} requires a value`)
        addFlag(name, value)
      } else {
        throw new RangeError(`Unknown flag: -${name}`)
      }
      continue
    }
    positionals.push(arg)
  }

  return { positionals, flags, booleans }
}

function getFlag(parsed: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const values = parsed.flags.get(name)
    if (values?.length) return values[values.length - 1]
  }
  return undefined
}

function getAllFlags(parsed: ParsedArgs, ...names: string[]): string[] {
  const result: string[] = []
  for (const name of names) {
    const values = parsed.flags.get(name)
    if (values) result.push(...values)
  }
  return result
}

function hasBool(parsed: ParsedArgs, ...names: string[]): boolean {
  return names.some((n) => parsed.booleans.has(n))
}

function parseNumber(value: string, label: string): number {
  const n = Number(value)
  if (!Number.isFinite(n)) throw new RangeError(`${label} must be a finite number`)
  return n
}

function parseInteger(value: string, label: string): number {
  const n = Number(value)
  if (!Number.isInteger(n)) throw new RangeError(`${label} must be an integer`)
  return n
}

function slugify(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[\s/\\:*?"<>|]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return cleaned || 'earth-model'
}

const HELP_TEXT = `google-earth - CLI for Google Earth RockTree 3D models & place search

Usage:
  google-earth <command> [options]

Commands:
  download [query]   Download 3D meshes as GLB or OBJ (+MTL/JPEG) (aliases: dl, mesh)
  search <query>     Search places on Google Earth
  labels <query>     Get building/place label anchors
  planetoid          Show Earth planetoid metadata (radius, rootEpoch)
  nodes [query]      List RockTree octant nodes at a place or coordinate
  node <path>        Show metadata for a specific octant path
  bulk [path] [ep]   Fetch BulkMetadata for a 4-multiple octant path

Download options:
  -q, --query <text>       Place query to resolve coordinates
  --index <n>              Search result index to use (default: 0)
  --lat <deg> --lng <deg>  Target latitude and longitude
  --path <octant>          Download specific octant path(s) (repeatable or comma-separated)
  -l, --level <2..22>      Octant detail level (default: 18)
  --max-nodes <1..256>     Maximum altitude branches (default: 32)
  -f, --format <glb|obj>   Output format (default: inferred from --out, else glb)
  -o, --out <path>         Output file or directory
  --coords <mode>          yup | enu | ecef-centered | ecef (default: yup)
  --split                  Write one OBJ/MTL per tile instead of merging (obj only)
  --texture-format <fmt>   jpeg | crn (default: jpeg)
  --no-textures            Omit textures from exported 3D models

Search / Labels options:
  --region <code>          Region code (e.g. JP, US)
  --span-lat <deg>         Latitude span for search ranking bias
  --span-lng <deg>         Longitude span for search ranking bias
  --bounds <s,w,n,e>       Strict lat/lng bounding box filter for labels

Global options:
  --lang <code>            Language code (default: en)
  --timeout <ms>           Request timeout in milliseconds
  --rocktree-url <url>     Override RockTree endpoint URL
  --search-url <url>       Override Earth search endpoint URL
  --json                   Output JSON
  -h, --help               Show this help
  -v, --version            Show version

Examples:
  google-earth download "東京タワー" --lang ja -o tokyo-tower.glb
  google-earth download --lat 35.6586 --lng 139.7454 -l 18 -f obj -o ./tower
  google-earth search "Eiffel Tower" --json
  google-earth labels "東京タワー" --bounds 35.65,139.73,35.67,139.76
  google-earth planetoid
`

function buildClientOptions(parsed: ParsedArgs): ClientOptions {
  const opts: ClientOptions = {}
  const lang = getFlag(parsed, 'lang')
  if (lang) opts.language = lang
  const timeout = getFlag(parsed, 'timeout')
  if (timeout !== undefined) opts.timeoutMs = parseInteger(timeout, 'timeout')
  const rockTreeUrl = getFlag(parsed, 'rocktree-url')
  if (rockTreeUrl) opts.rockTreeUrl = rockTreeUrl
  const searchUrl = getFlag(parsed, 'search-url')
  if (searchUrl) opts.searchUrl = searchUrl
  return opts
}

async function resolvePoint(
  client: EarthClient,
  parsed: ParsedArgs,
  positionalQuery?: string,
): Promise<{ point: LatLng; place?: Place; label: string }> {
  const latStr = getFlag(parsed, 'lat')
  const lngStr = getFlag(parsed, 'lng', 'lon')
  const query = getFlag(parsed, 'query', 'q') ?? positionalQuery

  if (latStr !== undefined || lngStr !== undefined) {
    if (latStr === undefined || lngStr === undefined) {
      throw new RangeError('Both --lat and --lng must be provided together')
    }
    const latitude = parseNumber(latStr, 'lat')
    const longitude = parseNumber(lngStr, 'lng')
    return {
      point: { latitude, longitude },
      label: `${latitude.toFixed(5)}_${longitude.toFixed(5)}`,
    }
  }

  if (!query) {
    throw new RangeError('Specify a place query or --lat/--lng')
  }
  const index = parseInteger(getFlag(parsed, 'index') ?? '0', 'index')
  if (index < 0) throw new RangeError('index must be >= 0')
  const search = await client.search(query, {
    language: getFlag(parsed, 'lang'),
    region: getFlag(parsed, 'region'),
  })
  const place = search.places[index]
  if (!place) {
    throw new Error(
      search.places.length
        ? `Search result index ${index} out of range (found ${search.places.length})`
        : `No places found for query: ${query}`,
    )
  }
  return {
    point: { latitude: place.latitude, longitude: place.longitude },
    place,
    label: place.name || query,
  }
}

function parseCoords(value: string | undefined): CoordinateSystem {
  const mode = value ?? 'yup'
  if (mode === 'yup' || mode === 'enu' || mode === 'ecef-centered' || mode === 'ecef') {
    return mode
  }
  throw new RangeError('coords must be one of: yup, enu, ecef-centered, ecef')
}

function parseTextureFormat(value: string | undefined): 1 | 6 {
  if (!value || value === 'jpeg' || value === 'jpg' || value === '1') return 1
  if (value === 'crn' || value === '6') return 6
  throw new RangeError('texture-format must be jpeg (1) or crn (6)')
}

function parseBounds(value: string) {
  const parts = value.split(',').map((s) => s.trim())
  if (parts.length !== 4) {
    throw new RangeError('bounds must be four comma-separated numbers: south,west,north,east')
  }
  const [south, west, north, east] = parts.map((p, i) =>
    parseNumber(p, ['south', 'west', 'north', 'east'][i]),
  )
  return { south, west, north, east }
}

export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text))
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text))
  const cwd = io.cwd ?? process.cwd()
  const version = io.version ?? pkg.version
  const createClient = io.createClient ?? ((opts: ClientOptions) => new EarthClient(opts))

  try {
    const parsed = parseCliArgs(argv)
    if (hasBool(parsed, 'version', 'v') && parsed.positionals.length === 0) {
      stdout(`${version}\n`)
      return 0
    }
    const [command, ...rest] = parsed.positionals
    if (!command || hasBool(parsed, 'help', 'h') || command === 'help') {
      stdout(HELP_TEXT)
      return 0
    }

    const asJson = hasBool(parsed, 'json')
    const client = createClient(buildClientOptions(parsed))

    switch (command) {
      case 'planetoid': {
        const planetoid = await client.getPlanetoid()
        if (asJson) {
          stdout(`${JSON.stringify(planetoid, null, 2)}\n`)
        } else {
          stdout(`Radius:       ${planetoid.radius} m\n`)
          stdout(`Root Epoch:   ${planetoid.rootEpoch}\n`)
          if (planetoid.minTerrainAltitude !== undefined) {
            stdout(`Min Altitude: ${planetoid.minTerrainAltitude} m\n`)
          }
          if (planetoid.maxTerrainAltitude !== undefined) {
            stdout(`Max Altitude: ${planetoid.maxTerrainAltitude} m\n`)
          }
        }
        return 0
      }

      case 'search': {
        const query = getFlag(parsed, 'query', 'q') ?? rest.join(' ')
        if (!query) throw new RangeError('search requires a query')
        const latStr = getFlag(parsed, 'lat')
        const lngStr = getFlag(parsed, 'lng', 'lon')
        const spanLatStr = getFlag(parsed, 'span-lat')
        const spanLngStr = getFlag(parsed, 'span-lng')
        const result = await client.search(query, {
          language: getFlag(parsed, 'lang'),
          region: getFlag(parsed, 'region'),
          location:
            latStr !== undefined && lngStr !== undefined
              ? {
                  latitude: parseNumber(latStr, 'lat'),
                  longitude: parseNumber(lngStr, 'lng'),
                }
              : undefined,
          span:
            spanLatStr !== undefined && spanLngStr !== undefined
              ? {
                  latitude: parseNumber(spanLatStr, 'span-lat'),
                  longitude: parseNumber(spanLngStr, 'span-lng'),
                }
              : undefined,
        })
        if (asJson) {
          stdout(`${JSON.stringify(result, null, 2)}\n`)
        } else if (!result.places.length) {
          stdout('No places found.\n')
        } else {
          result.places.forEach((p, idx) => {
            const addr = p.address ? ` — ${p.address}` : ''
            stdout(
              `[${idx}] ${p.name} (${p.latitude.toFixed(6)}, ${p.longitude.toFixed(6)})${addr}\n`,
            )
          })
        }
        return 0
      }

      case 'labels': {
        const query = getFlag(parsed, 'query', 'q') ?? rest.join(' ')
        if (!query) throw new RangeError('labels requires a query')
        const boundsStr = getFlag(parsed, 'bounds')
        const labels = await client.getBuildingLabels({
          query,
          language: getFlag(parsed, 'lang'),
          region: getFlag(parsed, 'region'),
          bounds: boundsStr ? parseBounds(boundsStr) : undefined,
        })
        if (asJson) {
          stdout(`${JSON.stringify(labels, null, 2)}\n`)
        } else if (!labels.length) {
          stdout('No labels found.\n')
        } else {
          for (const label of labels) {
            const addr = label.address ? ` — ${label.address}` : ''
            stdout(
              `${label.text} (${label.latitude.toFixed(6)}, ${label.longitude.toFixed(6)})${addr}\n`,
            )
          }
        }
        return 0
      }

      case 'nodes': {
        const level = parseInteger(getFlag(parsed, 'level', 'l') ?? '18', 'level')
        const maxNodes = parseInteger(getFlag(parsed, 'max-nodes') ?? '32', 'max-nodes')
        const resolved = await resolvePoint(client, parsed, rest.join(' ') || undefined)
        const nodes = await client.findNodes(resolved.point, { level, maxNodes })
        if (asJson) {
          stdout(
            `${JSON.stringify({ place: resolved.place, point: resolved.point, level, nodes }, null, 2)}\n`,
          )
        } else if (!nodes.length) {
          stdout(`No mesh nodes found at level ${level}.\n`)
        } else {
          for (const n of nodes) {
            stdout(
              `${n.path}  epoch=${n.epoch}  res=${n.metersPerTexel.toFixed(3)}m/tx  leaf=${n.isLeaf}\n`,
            )
          }
        }
        return 0
      }

      case 'node': {
        const octantPath = rest[0] ?? getFlag(parsed, 'path')
        if (!octantPath) throw new RangeError('node requires an octant path')
        const node = await client.getNodeMetadata(octantPath)
        if (asJson) {
          stdout(`${JSON.stringify(node, null, 2)}\n`)
        } else {
          stdout(`Path:             ${node.path}\n`)
          stdout(`Epoch:            ${node.epoch}\n`)
          stdout(`Bulk Epoch:       ${node.bulkMetadataEpoch}\n`)
          stdout(`Meters/Texel:     ${node.metersPerTexel}\n`)
          stdout(`Has Data:         ${node.hasData}\n`)
          stdout(`Is Leaf:          ${node.isLeaf}\n`)
          stdout(`Texture Formats:  ${node.availableTextureFormats}\n`)
        }
        return 0
      }

      case 'bulk': {
        const bulkPath = rest[0] ?? ''
        let epoch: number
        if (rest[1] !== undefined) {
          epoch = parseInteger(rest[1], 'epoch')
        } else if (bulkPath === '') {
          const planetoid = await client.getPlanetoid()
          epoch = planetoid.rootEpoch
        } else {
          const meta = await client.getNodeMetadata(bulkPath)
          epoch = meta.bulkMetadataEpoch
        }
        const bulk = await client.getBulk(bulkPath, epoch)
        if (asJson) {
          stdout(`${JSON.stringify(bulk, null, 2)}\n`)
        } else {
          stdout(`Bulk "${bulk.path}" (epoch ${bulk.epoch}): ${bulk.nodes.length} nodes\n`)
          for (const n of bulk.nodes) {
            stdout(
              `  ${n.path}  epoch=${n.epoch}  data=${n.hasData}  leaf=${n.isLeaf}  res=${n.metersPerTexel.toFixed(3)}m/tx\n`,
            )
          }
        }
        return 0
      }

      case 'download':
      case 'dl':
      case 'mesh': {
        const explicitPaths = getAllFlags(parsed, 'path')
          .flatMap((p) => p.split(','))
          .map((p) => p.trim())
          .filter(Boolean)

        const level = parseInteger(getFlag(parsed, 'level', 'l') ?? '18', 'level')
        const maxNodes = parseInteger(getFlag(parsed, 'max-nodes') ?? '32', 'max-nodes')
        const coords = parseCoords(getFlag(parsed, 'coords'))
        const textureFormat = parseTextureFormat(getFlag(parsed, 'texture-format'))
        const includeTextures = !hasBool(parsed, 'no-textures')
        const split = hasBool(parsed, 'split')
        const outFlag = getFlag(parsed, 'out', 'o')

        let format = getFlag(parsed, 'format', 'f')?.toLowerCase()
        if (!format) {
          if (outFlag?.toLowerCase().endsWith('.obj')) format = 'obj'
          else if (outFlag?.toLowerCase().endsWith('.glb')) format = 'glb'
          else format = 'glb'
        }
        if (format !== 'glb' && format !== 'obj') {
          throw new RangeError('format must be glb or obj')
        }

        let tiles: MeshTile[] = []
        let nodes: NodeMetadata[] = []
        let place: Place | undefined
        let point: LatLng | undefined
        let defaultName = 'earth-model'

        if (explicitPaths.length > 0) {
          defaultName = explicitPaths.length === 1 ? `tile-${explicitPaths[0]}` : 'earth-tiles'
          for (const p of explicitPaths) {
            const meta = await client.getNodeMetadata(p)
            nodes.push(meta)
            tiles.push(await client.getMesh(p, { metadata: meta, textureFormat }))
          }
        } else {
          const resolved = await resolvePoint(client, parsed, rest.join(' ') || undefined)
          place = resolved.place
          point = resolved.point
          defaultName = slugify(resolved.label)
          const result = await client.getMeshesAt(resolved.point, {
            level,
            maxNodes,
            textureFormat,
          })
          nodes = result.nodes
          tiles = result.tiles
        }

        let vertices = 0
        let triangles = 0
        for (const tile of tiles) {
          for (const mesh of tile.meshes) {
            vertices += mesh.positions.length / 3
            triangles += mesh.indices.length / 3
          }
        }

        const writtenFiles: string[] = []

        if (format === 'glb') {
          const targetFile = path.resolve(
            cwd,
            outFlag
              ? outFlag.toLowerCase().endsWith('.glb')
                ? outFlag
                : `${outFlag}.glb`
              : `${defaultName}.glb`,
          )
          await mkdir(path.dirname(targetFile), { recursive: true })
          const glb = toGlb(tiles, { coords, includeTextures })
          await writeFile(targetFile, glb)
          writtenFiles.push(targetFile)
        } else {
          const isObjFile = Boolean(outFlag?.toLowerCase().endsWith('.obj'))
          const outDir = path.resolve(
            cwd,
            outFlag ? (isObjFile ? path.dirname(outFlag) : outFlag) : defaultName,
          )
          await mkdir(outDir, { recursive: true })
          const origin = tiles[0]
            ? Array.from(tiles[0].matrixGlobeFromMesh.slice(12, 15))
            : [0, 0, 0]

          if (split) {
            for (const tile of tiles) {
              const mtlFilename = `${tile.path}.mtl`
              const bundle = toObjBundle([tile], {
                coords,
                origin,
                includeTextures,
                mtlFilename,
                texturePrefix: 'tex',
              })
              const objPath = path.join(outDir, `${tile.path}.obj`)
              await writeFile(objPath, bundle.obj)
              writtenFiles.push(objPath)
              if (bundle.mtl) {
                const mtlPath = path.join(outDir, mtlFilename)
                await writeFile(mtlPath, bundle.mtl)
                writtenFiles.push(mtlPath)
              }
              for (const tex of bundle.textures) {
                const texPath = path.join(outDir, tex.filename)
                await writeFile(texPath, tex.data)
                writtenFiles.push(texPath)
              }
            }
          } else {
            const baseName = isObjFile ? path.basename(outFlag!, '.obj') : defaultName
            const mtlFilename = `${baseName}.mtl`
            const bundle = toObjBundle(tiles, {
              coords,
              origin,
              includeTextures,
              mtlFilename,
              texturePrefix: baseName,
            })
            const objPath = path.join(outDir, `${baseName}.obj`)
            await writeFile(objPath, bundle.obj)
            writtenFiles.push(objPath)
            if (bundle.mtl) {
              const mtlPath = path.join(outDir, mtlFilename)
              await writeFile(mtlPath, bundle.mtl)
              writtenFiles.push(mtlPath)
            }
            for (const tex of bundle.textures) {
              const texPath = path.join(outDir, tex.filename)
              await writeFile(texPath, tex.data)
              writtenFiles.push(texPath)
            }
          }
        }

        const summary = {
          format,
          coords,
          place,
          point,
          level: explicitPaths.length ? undefined : level,
          tiles: tiles.map((t) => t.path),
          nodes: nodes.length,
          vertices,
          triangles,
          files: writtenFiles,
        }

        if (asJson) {
          stdout(`${JSON.stringify(summary, null, 2)}\n`)
        } else {
          if (place) {
            stdout(
              `Place:     ${place.name} (${place.latitude.toFixed(6)}, ${place.longitude.toFixed(6)})\n`,
            )
          } else if (point) {
            stdout(`Point:     ${point.latitude.toFixed(6)}, ${point.longitude.toFixed(6)}\n`)
          }
          stdout(`Tiles:     ${tiles.length} (${tiles.map((t) => t.path).join(', ')})\n`)
          stdout(`Geometry:  ${vertices} vertices, ${triangles} triangles (${coords})\n`)
          stdout(`Format:    ${format.toUpperCase()}\n`)
          stdout(`Output:\n`)
          for (const file of writtenFiles) {
            stdout(`  ${file}\n`)
          }
        }
        return 0
      }

      default:
        throw new RangeError(`Unknown command: ${command}. Run with --help for usage.`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr(`Error: ${message}\n`)
    return 1
  }
}
