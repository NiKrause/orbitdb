/**
 * Finds where the first CBOR item in a list of bytes ends, so that items sent
 * one after another on a stream can be told apart.
 *
 * Only the structure is read: the type and length of each part. Any CBOR with
 * definite lengths is accepted, which covers every dag-cbor block. Whether the
 * item is a valid block is left to its decoder.
 *
 * @function
 * @param {Uint8ArrayList} bytes The bytes received so far.
 * @param {number} maxLength The longest item to accept, in bytes.
 * @return {number|undefined} The length of the first item in bytes, or
 * undefined if bytes does not hold all of it yet.
 * @throws {Error} If the item has an indefinite length or a reserved value, or
 * is longer than maxLength.
 * @private
 */
const cborItemLength = (bytes, maxLength) => {
  let pos = 0
  let remaining = 1 // items still to be read, nested ones included

  while (remaining > 0) {
    if (pos >= bytes.byteLength) {
      return
    }
    const initial = bytes.get(pos)
    const major = initial >> 5
    const info = initial & 0x1f
    if (info > 27) {
      throw new Error('CBOR item has an indefinite length or a reserved value')
    }
    // Values below 24 are the argument itself; 24 to 27 announce 1, 2, 4 or 8
    // bytes that hold it.
    const argumentLength = info < 24 ? 0 : 1 << (info - 24)
    if (pos + 1 + argumentLength > bytes.byteLength) {
      return
    }
    let argument = info
    if (argumentLength > 0) {
      argument = 0
      for (let i = 1; i <= argumentLength; i++) {
        argument = argument * 256 + bytes.get(pos + i)
      }
    }
    pos += 1 + argumentLength
    remaining--

    if (major === 2 || major === 3) {
      // byte string or text string: the argument is its length
      pos += argument
    } else if (major === 4) {
      // array: the argument is its number of items
      remaining += argument
    } else if (major === 5) {
      // map: the argument is its number of key and value pairs
      remaining += 2 * argument
    } else if (major === 6) {
      // tag: one item follows
      remaining += 1
    }
    // Integers and simple values (major 0, 1 and 7) end with their argument.

    // Every item still to be read takes at least one byte.
    if (pos + remaining > maxLength) {
      throw new Error(`CBOR item is longer than ${maxLength} bytes`)
    }
  }

  return pos <= bytes.byteLength ? pos : undefined
}

export default cborItemLength
