import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { ProtocolError } from './errors'
import { validateLocation } from './geo'
import type { Place, SearchOptions, SearchResult } from './types'

type XmlObject = Record<string, unknown>
const object = (v: unknown): XmlObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as XmlObject) : {}
const array = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])
const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined
function officialWebsite(value: unknown): string | undefined {
  const raw = text(value)
  if (!raw) return
  try {
    const url = new URL(raw, 'https://www.google.com')
    const target =
      url.hostname === 'www.google.com' && url.pathname === '/url'
        ? new URL(url.searchParams.get('q') ?? '')
        : url
    if (['https:', 'http:'].includes(target.protocol)) return target.href
  } catch {
    /* Optional malformed URL: preserve other place fields. */
  }
}
export function searchUrl(
  base: string,
  query: string,
  options: SearchOptions,
  language: string,
): string {
  if (!query.trim() || query.length > 2000)
    throw new RangeError('Query must contain 1..2000 characters')
  const url = new URL(base)
  const params: Record<string, string> = {
    q: query,
    hl: options.language ?? language,
    output: 'xml',
    client: 'earth-client',
    cv: '7.3.7.1327',
    ie: 'utf-8',
    prune: 'earth',
    ui: 'earth',
    view: 'teaser',
  }
  if (options.region) params.gl = options.region
  if (options.location) {
    validateLocation(options.location)
    params.sll = `${options.location.latitude},${options.location.longitude}`
  }
  if (options.span) {
    if (
      !Number.isFinite(options.span.latitude) ||
      options.span.latitude <= 0 ||
      options.span.latitude > 180 ||
      !Number.isFinite(options.span.longitude) ||
      options.span.longitude <= 0 ||
      options.span.longitude > 360
    )
      throw new RangeError('Search span must be positive and within 180/360 degrees')
    params.sspn = `${options.span.latitude},${options.span.longitude}`
  }
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.href
}
export function parseSearch(xml: string, query: string, sourceUrl: string): SearchResult {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new ProtocolError('DTD/entity declarations are not supported')
  if (XMLValidator.validate(xml) !== true) throw new ProtocolError('Invalid search XML')
  const document: unknown = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    parseTagValue: false,
    parseAttributeValue: false,
    processEntities: true,
  }).parse(xml)
  const root = object(object(document).RootElement)
  if (!('omnibox_content' in root))
    throw new ProtocolError('Unexpected Earth search response (missing omnibox_content)')
  const box = object(root.omnibox_content)
  const places: Place[] = []
  const seen = new Set<string>()
  for (const entry of array(box.omnibox_entry)) {
    const card = object(object(entry).place_card)
    if (!Object.keys(card).length) continue
    const location = object(card.lat_lng),
      name = text(card.title)
    const latitude = Number(location['@lat']),
      longitude = Number(location['@lng'])
    if (!name || location['@lat'] === undefined || location['@lng'] === undefined)
      throw new ProtocolError('Place card is missing its name or coordinates')
    try {
      validateLocation({ latitude, longitude })
    } catch {
      throw new ProtocolError('Invalid place coordinates')
    }
    const id = text(card.feature_id),
      key = id ?? `${name}:${latitude}:${longitude}`
    if (seen.has(key)) continue
    seen.add(key)
    const summary = object(card.editorial_summaries)
    places.push({
      id,
      name,
      latitude,
      longitude,
      address:
        text(card.single_line_address) ??
        (array(card.address_line).map(text).filter(Boolean).join(', ') || undefined),
      phone: text(card.phone_number),
      website: officialWebsite(object(card.authority_page_link).url),
      description:
        text(object(summary.medium_summary).text) ?? text(object(summary.short_summary).text),
      machineId: text(card.machine_id),
    })
  }
  return {
    query: text(box.canonical_query) ?? query,
    places,
    moreAvailable: box['@more_place_cards_available'] === 'true',
    sourceUrl,
  }
}
