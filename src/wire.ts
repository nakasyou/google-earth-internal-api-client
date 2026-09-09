import { ProtocolError } from './errors'

/** Small protobuf reader. Unknown fields are retained/skipped without guessing message types. */
export class Reader {
  offset = 0
  private readonly view: DataView
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  get remaining() {
    return this.bytes.length - this.offset
  }
  require(count: number) {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.remaining)
      throw new ProtocolError('Truncated or oversized protobuf field')
  }
  varint(): number {
    let value = 0
    for (let i = 0; i < 8; i++) {
      this.require(1)
      const byte = this.bytes[this.offset++]
      value += (byte & 127) * 2 ** (7 * i)
      if (!Number.isSafeInteger(value)) throw new ProtocolError('Unsafe protobuf integer')
      if (byte < 128) return value
    }
    throw new ProtocolError('Invalid protobuf varint')
  }
  chunk(): Uint8Array {
    const size = this.varint()
    this.require(size)
    const result = this.bytes.subarray(this.offset, this.offset + size)
    this.offset += size
    return result
  }
  float(size: 4 | 8): number {
    this.require(size)
    const v =
      size === 4 ? this.view.getFloat32(this.offset, true) : this.view.getFloat64(this.offset, true)
    this.offset += size
    if (!Number.isFinite(v)) throw new ProtocolError('Non-finite protobuf float')
    return v
  }
}
type Field = { wire: number; value: number | Uint8Array }
export class Message {
  private readonly fields = new Map<number, Field[]>()
  constructor(bytes: Uint8Array) {
    const r = new Reader(bytes)
    while (r.remaining) {
      const tag = r.varint(),
        id = Math.floor(tag / 8),
        wire = tag % 8
      if (id < 1 || id > 536870911) throw new ProtocolError('Invalid protobuf field number')
      let value: number | Uint8Array
      if (wire === 0) value = r.varint()
      else if (wire === 1) value = r.float(8)
      else if (wire === 2) value = r.chunk()
      else if (wire === 5) value = r.float(4)
      else throw new ProtocolError(`Unsupported protobuf wire type ${wire}`)
      const fields = this.fields.get(id) ?? []
      fields.push({ wire, value })
      this.fields.set(id, fields)
    }
  }
  has(id: number) {
    return this.fields.has(id)
  }
  number(id: number, fallback = 0): number {
    const f = this.fields.get(id)?.at(-1)
    if (!f) return fallback
    if (typeof f.value !== 'number') throw new ProtocolError(`Expected numeric field ${id}`)
    return f.value
  }
  bytes(id: number): Uint8Array {
    const f = this.fields.get(id)?.at(-1)
    if (!f) return new Uint8Array()
    if (!(f.value instanceof Uint8Array)) throw new ProtocolError(`Expected bytes field ${id}`)
    return f.value
  }
  string(id: number) {
    return new TextDecoder('utf-8', { fatal: true }).decode(this.bytes(id))
  }
  messages(id: number): Message[] {
    return (this.fields.get(id) ?? []).map((f) => {
      if (!(f.value instanceof Uint8Array)) throw new ProtocolError(`Expected message field ${id}`)
      return new Message(f.value)
    })
  }
  chunks(id: number): Uint8Array[] {
    return (this.fields.get(id) ?? []).map((f) => {
      if (!(f.value instanceof Uint8Array)) throw new ProtocolError(`Expected bytes field ${id}`)
      return f.value
    })
  }
  numbers(id: number, type: 'double' | 'float' | 'uint'): number[] {
    const result: number[] = []
    for (const f of this.fields.get(id) ?? []) {
      if (typeof f.value === 'number') result.push(f.value)
      else {
        const r = new Reader(f.value)
        while (r.remaining)
          result.push(type === 'uint' ? r.varint() : r.float(type === 'double' ? 8 : 4))
      }
    }
    return result
  }
}
