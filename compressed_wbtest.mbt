///|
test "raw LZF handles overlapping matches and the maximum distance" {
  assert_eq(lzf_decode(b"\x01ab\x80\x01"[:], 8), b"abababab")
  assert_eq(lzf_decode(b"\x00x\xe0\xff\x00"[:], 265), Bytes::make(265, b'x'))
  let encoded = @buffer.Buffer()
  for i in 0..<256 {
    encoded.write_byte(b'\x1f')
    encoded.write_bytesview(Bytes::make(32, i.to_byte())[:])
  }
  encoded.write_bytesview(b"\x3f\xff"[:])
  let output = lzf_decode(encoded.to_bytes()[:], 8195)
  assert_eq(output[8191], b'\xff')
  assert_eq(output[8192:], b"\x00\x00\x00"[:])
}

///|
test "raw LZF rejects malformed tokens and incorrect output lengths" {
  for
    (input, size, why) in [
      (b"\x02ab", 3, "LZF byte 0: truncated literal"),
      (b"\x01ab", 1, "LZF byte 0: literal exceeds declared output size"),
      (b"\xe0", 9, "LZF byte 0: missing extended match length"),
      (b"\xe0\x00", 9, "LZF byte 0: missing match offset"),
      (b"\x20\x00", 3, "LZF byte 0: match precedes start of output"),
      (b"\x00a\x20\x00", 3, "LZF byte 2: match exceeds declared output size"),
      (b"\x00a", 2, "LZF output size: expected 2 bytes, got 1"),
    ] {
    let message = try {
      ignore(lzf_decode(input[:], size))
      ""
    } catch {
      Invalid(msg) => msg
      err => raise err
    }
    assert_eq(message, why)
  }
}

///|
test "compressed field planes keep adjacent COUNT components together" {
  let file = b"VERSION 0.7\nFIELDS tag descriptor\nSIZE 1 2\nTYPE U I\nCOUNT 1 2\nWIDTH 1\nHEIGHT 2\nPOINTS 2\nDATA binary_compressed\n\x0b\x00\x00\x00\x0a\x00\x00\x00\x09\x07\x08\x01\x00\xfe\xff\x02\x00\xfd\xff"
  let cloud = decode(file)
  assert_eq((cloud.meta.width, cloud.meta.height), (1, 2))
  assert_eq(cloud.records(), b"\x07\x01\x00\xfe\xff\x08\x02\x00\xfd\xff"[:])
  assert_eq(cloud.get(1, "descriptor", component=1), Signed(-3))
}

///|
test "compressed sizes are unsigned and validated before decompressing" {
  let meta = metadata(layout([("tag", U8, 1)]), 1, 1)
  for
    (input, why) in [
      (b"", "TruncatedPayload: expected 8 compressed size bytes, got 0"),
      (
        b"\x00\x00\x00\x00\xff\xff\xff\xff", "uncompressed size: expected 1 bytes, got 4294967295",
      ),
      (
        b"\xff\xff\xff\xff\x01\x00\x00\x00", "TruncatedPayload: expected 4294967295 compressed bytes, got 0",
      ),
      (
        b"\x00\x00\x00\x00\x01\x00\x00\x00\x00", "TrailingData: expected 0 compressed bytes, got 1",
      ),
    ] {
    let message = try {
      ignore(decode_compressed(meta, input[:]))
      ""
    } catch {
      Invalid(msg) => msg
      err => raise err
    }
    assert_eq(message, why)
  }
}

///|
test "LZF writes real matches and supports literal-only expansion" {
  let repeated = Bytes::make(4096, b'x')
  let packed = lzf_encode(repeated[:])
  assert_true(packed.length() < 64)
  assert_eq(packed[:2], b"\x00x"[:])
  assert_true(packed[2].to_int() >= 32)
  assert_eq(lzf_decode(packed[:], repeated.length()), repeated)
  for size in [1, 31, 32, 33, 256] {
    let literal = Bytes::makei(size, i => i.to_byte())
    let packed = lzf_encode(literal[:])
    assert_eq(packed.length(), size + (size + 31) / 32)
    assert_eq(lzf_decode(packed[:], size), literal)
  }
}

///|
test "binary_compressed preserves signed zero and NaN payloads" {
  let meta = metadata(layout([("v", F32, 2), ("t", F64, 1)]), 2, 1, viewpoint=[
    -0.0, 0, 0, 1, 0, 0, 0,
  ])
  let cloud = from_rows(meta, [
    [
      Single(-0.0F),
      Single(Float::reinterpret_from_int(0x7fc00012)),
      Real(1700000000.125),
    ],
    [
      Single(0.0F),
      Single(Float::reinterpret_from_int(0xffc00034)),
      Real(1700000000.25),
    ],
  ])
  let encoded = encode(cloud, BinaryCompressed)
  assert_eq(parse_header(encoded).encoding, BinaryCompressed)
  let restored = decode(encoded)
  assert_eq(restored.records(), cloud.records())
  assert_eq(cloud.compare(restored).difference_count, 0)
}
