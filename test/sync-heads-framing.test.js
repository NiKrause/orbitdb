import { strictEqual, deepStrictEqual } from 'assert'
import { rimraf } from 'rimraf'
import { copy } from 'fs-extra'
import Sync from '../src/sync.js'
import { Log, Identities, KeyStore } from '../src/index.js'
import connectPeers from './utils/connect-nodes.js'
import testKeysPath from './fixtures/test-keys-path.js'
import LRUStorage from '../src/storage/lru.js'
import IPFSBlockStorage from '../src/storage/ipfs-block.js'
import ComposedStorage from '../src/storage/composed.js'
import createHelia from './utils/create-helia.js'

const keysPath = './testkeys'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitUntil = async (check, ms) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await check()) {
      return
    }
    await sleep(50)
  }
}

/**
 * Heads are sent one after another on the stream, and a stream hands its
 * reader whatever it has buffered. The peer that dials starts reading only
 * once the dial has resolved, by which time the other side has usually sent
 * all of its heads, so they reach it as one chunk. A head larger than the
 * muxer's message size reaches either side in several chunks.
 *
 * In these tests the peer holding the heads does not dial (its dial is made to
 * fail as if the protocol were unsupported, which Sync skips silently), so the
 * reader's own dial is the only exchange: what it does not decode is lost.
 */
describe('Sync protocol: heads on the wire', function () {
  this.timeout(30000)

  let ipfs1, ipfs2
  let keystore
  let identities
  let testIdentity1, testIdentity2, testIdentity3
  let dialProtocol

  before(async () => {
    [ipfs1, ipfs2] = await Promise.all([createHelia(), createHelia()])

    await connectPeers(ipfs1, ipfs2)

    await copy(testKeysPath, keysPath)
    keystore = await KeyStore({ path: keysPath })
    identities = await Identities({ keystore })
    testIdentity1 = await identities.createIdentity({ id: 'userA' })
    testIdentity2 = await identities.createIdentity({ id: 'userB' })
    testIdentity3 = await identities.createIdentity({ id: 'userC' })

    dialProtocol = ipfs1.libp2p.dialProtocol.bind(ipfs1.libp2p)
    ipfs1.libp2p.dialProtocol = async (peerId, protocol, options) => {
      if (String(protocol).startsWith('/orbitdb/heads/')) {
        const err = new Error('this peer does not open the heads exchange')
        err.name = 'UnsupportedProtocolError'
        throw err
      }
      return dialProtocol(peerId, protocol, options)
    }
  })

  after(async () => {
    if (dialProtocol) {
      ipfs1.libp2p.dialProtocol = dialProtocol
    }
    await ipfs1.stop()
    await ipfs2.stop()
    await rimraf('./ipfs1')
    await rimraf('./ipfs2')
    if (keystore) {
      await keystore.close()
    }
    await rimraf(keysPath)
  })

  const entryStorage = async (ipfs) => ComposedStorage(
    await LRUStorage({ size: 1000 }),
    await IPFSBlockStorage({ ipfs, pin: true })
  )

  /**
   * Start Sync for a reader and then for a holder of the same log, and collect
   * what the reader receives through the heads exchange. The reader starts
   * first so that it learns of the holder's subscription and dials it.
   */
  const exchange = async (holder, logId, expected) => {
    const reader = await Log(testIdentity2, { logId, entryStorage: await entryStorage(ipfs2) })
    const received = []
    const errors = []

    const sync2 = await Sync({
      ipfs: ipfs2,
      log: reader,
      onSynced: async (entry) => {
        received.push(entry.hash)
        await reader.joinEntry(entry)
      }
    })
    sync2.events.on('error', (e) => errors.push(e.message))
    const sync1 = await Sync({ ipfs: ipfs1, log: holder, onSynced: () => {} })

    await waitUntil(() => received.length >= expected || errors.length > 0, 10000)

    await sync1.stop()
    await sync2.stop()
    await reader.close()

    return { received, errors }
  }

  describe('several heads', () => {
    let holder
    let heads
    let result

    before(async () => {
      holder = await Log(testIdentity1, { logId: 'framing-many', entryStorage: await entryStorage(ipfs1) })
      const second = await Log(testIdentity2, { logId: 'framing-many' })
      const third = await Log(testIdentity3, { logId: 'framing-many' })

      await holder.append('from A')
      await second.append('from B')
      await third.append('from C')
      await holder.join(second)
      await holder.join(third)

      heads = (await holder.heads()).map((e) => e.hash).sort()

      result = await exchange(holder, 'framing-many', heads.length)

      await second.close()
      await third.close()
    })

    after(async () => {
      if (holder) {
        await holder.close()
      }
    })

    it('holds three concurrent heads', () => {
      strictEqual(heads.length, 3)
    })

    it('decodes every head', () => {
      deepStrictEqual(result.errors, [])
    })

    it('hands every head to onSynced', () => {
      deepStrictEqual([...result.received].sort(), heads)
    })
  })

  describe('a head larger than one muxer message', () => {
    let holder
    let head
    let result

    before(async () => {
      holder = await Log(testIdentity1, { logId: 'framing-large', entryStorage: await entryStorage(ipfs1) })
      head = await holder.append('x'.repeat(300 * 1024))

      result = await exchange(holder, 'framing-large', 1)
    })

    after(async () => {
      if (holder) {
        await holder.close()
      }
    })

    it('decodes the head', () => {
      deepStrictEqual(result.errors, [])
    })

    it('hands the head to onSynced', () => {
      deepStrictEqual(result.received, [head.hash])
    })
  })

  describe('a head cut off by the end of the stream', () => {
    const logId = 'framing-cut-off'
    const protocol = '/orbitdb/heads/' + logId
    let errors

    before(async () => {
      const writer = await Log(testIdentity1, { logId })
      const head = await writer.append('cut off')
      const bytes = await writer.storage.get(head.hash)
      await writer.close()

      const reader = await Log(testIdentity2, { logId })
      errors = []
      const sync = await Sync({ ipfs: ipfs2, log: reader, onSynced: () => {} })
      sync.events.on('error', (e) => errors.push(e.message))

      // A peer that answers the exchange with all but the last byte of a head.
      await ipfs1.libp2p.handle(protocol, async (stream) => {
        stream.send(bytes.subarray(0, bytes.byteLength - 1))
        await stream.close()
      })
      await ipfs1.libp2p.services.pubsub.subscribe(logId)

      await waitUntil(() => errors.length > 0, 10000)

      await ipfs1.libp2p.services.pubsub.unsubscribe(logId)
      await ipfs1.libp2p.unhandle(protocol)
      await sync.stop()
      await reader.close()
    })

    it('reports an error', () => {
      strictEqual(errors.length, 1)
    })
  })
})
