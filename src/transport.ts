import { EarthSdkError, HttpError, ProtocolError } from './errors'
import type { ClientOptions, RequestOptions, FetchFunction } from './types'

export class Transport {
  private readonly cache = new Map<string, { bytes: Uint8Array; expires: number }>()
  private readonly fetcher: FetchFunction
  private readonly timeout: number
  private readonly maxBytes: number
  private readonly entries: number
  private readonly ttl: number
  constructor(options: ClientOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.timeout = options.timeoutMs ?? 20000
    this.maxBytes = options.maxResponseBytes ?? 32 * 1024 * 1024
    this.entries = options.cacheEntries ?? 32
    this.ttl = options.cacheTtlMs ?? 60000
    for (const n of [this.timeout, this.maxBytes, this.entries, this.ttl])
      if (!Number.isSafeInteger(n) || n < 0)
        throw new RangeError('Transport limits must be non-negative integers')
    if (this.timeout === 0 || this.maxBytes === 0)
      throw new RangeError('Timeout and response limit must be positive')
  }
  clearCache() {
    this.cache.clear()
  }
  async bytes(url: string, options: RequestOptions = {}, cache = true): Promise<Uint8Array> {
    options.signal?.throwIfAborted()
    const old = this.cache.get(url)
    if (cache && old && old.expires > Date.now()) {
      this.cache.delete(url)
      this.cache.set(url, old)
      return old.bytes.slice()
    }
    this.cache.delete(url)
    const timeout = AbortSignal.timeout(this.timeout)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    let response: Response
    try {
      response = await this.fetcher(url, { signal, credentials: 'omit' })
    } catch (error) {
      if (signal.aborted) throw signal.reason
      throw new EarthSdkError(`Unable to fetch ${url}`, { cause: error })
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new HttpError(response.status, url)
    }
    const declared = Number(response.headers.get('content-length'))
    if (declared > this.maxBytes) {
      await response.body?.cancel()
      throw new ProtocolError('Response exceeds maxResponseBytes')
    }
    const reader = response.body?.getReader()
    if (!reader) throw new ProtocolError('Empty response body')
    const parts: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > this.maxBytes) {
          await reader.cancel()
          throw new ProtocolError('Response exceeds maxResponseBytes')
        }
        parts.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const part of parts) {
      bytes.set(part, offset)
      offset += part.length
    }
    if (cache && this.entries > 0) {
      this.cache.set(url, { bytes: bytes.slice(), expires: Date.now() + this.ttl })
      while (this.cache.size > this.entries) this.cache.delete(this.cache.keys().next().value!)
    }
    return bytes
  }
}
