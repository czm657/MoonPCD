///|
// FIPS 180-4 SHA-256 for interoperable verification of viewer sidecars.
// The index is unkeyed and carries no signature.
let geometry_sha_rounds : FixedArray[UInt32] = [
  0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U, 0x3956c25bU, 0x59f111f1U, 0x923f82a4U,
  0xab1c5ed5U, 0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U, 0x72be5d74U, 0x80deb1feU,
  0x9bdc06a7U, 0xc19bf174U, 0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU, 0x2de92c6fU,
  0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU, 0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U,
  0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U, 0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU,
  0x53380d13U, 0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U, 0xa2bfe8a1U, 0xa81a664bU,
  0xc24b8b70U, 0xc76c51a3U, 0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U, 0x19a4c116U,
  0x1e376c08U, 0x2748774cU, 0x34b0bcb5U, 0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
  0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U, 0x90befffaU, 0xa4506cebU, 0xbef9a3f7U,
  0xc67178f2U,
]

///|
fn geometry_sha_rotate(value : UInt32, n : Int32) -> UInt32 {
  (value >> n) | (value << (32 - n))
}

///|
fn geometry_sha_compress(
  state : FixedArray[UInt32],
  words : FixedArray[UInt32],
) -> Unit {
  for i in 16..<64 {
    let x = words[i - 15]
    let y = words[i - 2]
    let a = geometry_sha_rotate(x, 7) ^ geometry_sha_rotate(x, 18) ^ (x >> 3)
    let b = geometry_sha_rotate(y, 17) ^ geometry_sha_rotate(y, 19) ^ (y >> 10)
    words[i] = words[i - 16] + a + words[i - 7] + b
  }
  let mut a = state[0]
  let mut b = state[1]
  let mut c = state[2]
  let mut d = state[3]
  let mut e = state[4]
  let mut f = state[5]
  let mut g = state[6]
  let mut h = state[7]
  for i in 0..<64 {
    let choose = (e & f) ^ ((e ^ 0xffffffffU) & g)
    let majority = (a & b) ^ (a & c) ^ (b & c)
    let sigma_a = geometry_sha_rotate(a, 2) ^
      geometry_sha_rotate(a, 13) ^
      geometry_sha_rotate(a, 22)
    let sigma_e = geometry_sha_rotate(e, 6) ^
      geometry_sha_rotate(e, 11) ^
      geometry_sha_rotate(e, 25)
    let t1 = h + sigma_e + choose + geometry_sha_rounds[i] + words[i]
    let t2 = sigma_a + majority
    h = g
    g = f
    f = e
    e = d + t1
    d = c
    c = b
    b = a
    a = t1 + t2
  }
  state[0] = state[0] + a
  state[1] = state[1] + b
  state[2] = state[2] + c
  state[3] = state[3] + d
  state[4] = state[4] + e
  state[5] = state[5] + f
  state[6] = state[6] + g
  state[7] = state[7] + h
}

///|
fn geometry_sha_word(input : BytesView, p : Int32) -> UInt32 {
  (input[p].to_uint() << 24) |
  (input[p + 1].to_uint() << 16) |
  (input[p + 2].to_uint() << 8) |
  input[p + 3].to_uint()
}

///|
fn geometry_sha256(input : BytesView) -> Bytes {
  let state = FixedArray::from_array([
    0x6a09e667U, 0xbb67ae85U, 0x3c6ef372U, 0xa54ff53aU, 0x510e527fU, 0x9b05688cU,
    0x1f83d9abU, 0x5be0cd19U,
  ])
  let words = FixedArray::make(64, 0U)
  let blocks = input.length() / 64
  for block in 0..<blocks {
    for i in 0..<16 {
      words[i] = geometry_sha_word(input, block * 64 + i * 4)
    }
    geometry_sha_compress(state, words)
  }
  let last = blocks * 64
  let remaining = input.length() - last
  let padding = if remaining < 56 { 64 } else { 128 }
  let bits = input.length().to_uint64() * 8UL
  let tail = Bytes::makei(padding, i => {
    if i < remaining {
      input[last + i]
    } else if i == remaining {
      b'\x80'
    } else if i >= padding - 8 {
      (bits >> ((padding - i - 1) * 8)).to_byte()
    } else {
      b'\x00'
    }
  })
  for block in 0..<(padding / 64) {
    for i in 0..<16 {
      words[i] = geometry_sha_word(tail[:], block * 64 + i * 4)
    }
    geometry_sha_compress(state, words)
  }
  Bytes::makei(32, i => (state[i / 4] >> ((3 - i % 4) * 8)).to_byte())
}

///|
test "sidecar SHA-256 interoperability vectors" {
  assert_eq(
    geometry_sha256(b"abc"[:]),
    b"\xba\x78\x16\xbf\x8f\x01\xcf\xea\x41\x41\x40\xde\x5d\xae\x22\x23\xb0\x03\x61\xa3\x96\x17\x7a\x9c\xb4\x10\xff\x61\xf2\x00\x15\xad",
  )
  assert_eq(
    geometry_sha256(
      b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"[:],
    ),
    b"\x24\x8d\x6a\x61\xd2\x06\x38\xb8\xe5\xc0\x26\x93\x0c\x3e\x60\x39\xa3\x3c\xe4\x59\x64\xff\x21\x67\xf6\xec\xed\xd4\x19\xdb\x06\xc1",
  )
}
