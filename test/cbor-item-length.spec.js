import { strictEqual, throws } from 'assert'
import * as dagCbor from '@ipld/dag-cbor'
import { CID } from 'multiformats/cid'
import { Uint8ArrayList } from 'uint8arraylist'
import cborItemLength from '../src/utils/cbor-item-length.js'

const max = 4 * 1024 * 1024

const list = (...parts) => new Uint8ArrayList(...parts.map((p) => Uint8Array.from(p)))

const cid = CID.parse('zdpuAsxVFKAoY6z8LnLsUtTKkGB4deEcXmhyAEbwkefaLsXR6')

const values = [
  0,
  23,
  24,
  255,
  65536,
  Number.MAX_SAFE_INTEGER,
  -1,
  -1000,
  1.5,
  true,
  false,
  null,
  '',
  'a text',
  'x'.repeat(300 * 1024),
  new Uint8Array(0),
  new Uint8Array(70000),
  [],
  [1, [2, [3, []]]],
  {},
  { a: 1, b: { c: [cid, cid], d: 'e' } },
  {
    id: 'log',
    payload: { op: 'PUT', key: null, value: 'from A' },
    next: [cid],
    refs: [cid, cid, cid],
    clock: { id: 'abc', time: 3 },
    v: 2,
    key: 'key',
    identity: 'identity',
    sig: 'sig'
  }
]

describe('cborItemLength', () => {
  it('returns the length of a whole item', () => {
    for (const value of values) {
      const bytes = dagCbor.encode(value)
      strictEqual(cborItemLength(new Uint8ArrayList(bytes), max), bytes.byteLength)
    }
  })

  it('returns undefined while any part of the item is missing', () => {
    for (const value of values) {
      const bytes = dagCbor.encode(value)
      const step = Math.max(1, Math.floor(bytes.byteLength / 50))
      for (let length = 0; length < bytes.byteLength; length += step) {
        strictEqual(cborItemLength(new Uint8ArrayList(bytes.subarray(0, length)), max), undefined)
      }
      strictEqual(cborItemLength(new Uint8ArrayList(bytes.subarray(0, bytes.byteLength - 1)), max), undefined)
    }
  })

  it('returns the length of the first of several items', () => {
    const first = dagCbor.encode(values[values.length - 1])
    const second = dagCbor.encode({ a: 1 })
    strictEqual(cborItemLength(new Uint8ArrayList(first, second, first), max), first.byteLength)
  })

  it('reads an item spread over many buffers', () => {
    const bytes = dagCbor.encode(values[values.length - 1])
    const bytesList = new Uint8ArrayList()
    for (let i = 0; i < bytes.byteLength; i += 7) {
      bytesList.append(bytes.subarray(i, i + 7))
    }
    strictEqual(cborItemLength(bytesList, max), bytes.byteLength)
  })

  it('reads arguments of 1, 2, 4 and 8 bytes', () => {
    strictEqual(cborItemLength(list([0x18, 0xff]), max), 2)
    strictEqual(cborItemLength(list([0x19, 0xff, 0xff]), max), 3)
    strictEqual(cborItemLength(list([0x1a, 0xff, 0xff, 0xff, 0xff]), max), 5)
    strictEqual(cborItemLength(list([0x1b, 0, 0, 0, 0, 0, 0, 0, 1]), max), 9)
    strictEqual(cborItemLength(list([0xf9, 0x3c, 0x00]), max), 3)
    strictEqual(cborItemLength(list([0xfb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0]), max), 9)
  })

  it('throws on an item of indefinite length', () => {
    throws(() => cborItemLength(list([0x9f, 0x01, 0xff]), max), /indefinite/)
    throws(() => cborItemLength(list([0x5f, 0x41, 0x00, 0xff]), max), /indefinite/)
    throws(() => cborItemLength(list([0x82, 0x01, 0xbf]), max), /indefinite/)
  })

  it('throws on a reserved value', () => {
    throws(() => cborItemLength(list([0x1c]), max), /reserved/)
  })

  it('throws as soon as a string is announced longer than the limit', () => {
    // a byte string of 1 MiB, of which only the header has arrived
    throws(() => cborItemLength(list([0x5a, 0x00, 0x10, 0x00, 0x00]), 1024), /longer than 1024 bytes/)
  })

  it('throws as soon as more items are announced than the limit can hold', () => {
    throws(() => cborItemLength(list([0xbb, 0, 0, 0, 1, 0, 0, 0, 0]), 1024), /longer than 1024 bytes/)
  })

  it('accepts an item exactly as long as the limit', () => {
    const bytes = dagCbor.encode('x'.repeat(1000))
    strictEqual(cborItemLength(new Uint8ArrayList(bytes), bytes.byteLength), bytes.byteLength)
    throws(() => cborItemLength(new Uint8ArrayList(bytes), bytes.byteLength - 1), /longer than/)
  })
})
