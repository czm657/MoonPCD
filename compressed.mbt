///|
/// The PCD envelope has two little-endian uint32 sizes followed by one LZF
/// stream. Its decompressed data groups each complete field (including COUNT)
/// across all points. Repack into the same record layout used by binary.
fn decode_compressed(
  meta : Metadata,
  input : BytesView,
) -> Cloud raise PcdError {
  guard input.length() >= 8 else {
    raise Invalid(
      "TruncatedPayload: expected 8 compressed size bytes, got \{input.length()}",
    )
  }
  let compressed_size = word(input, 0).reinterpret_as_uint()
  let raw_size = word(input, 4).reinterpret_as_uint()
  let expected = meta.points * meta.layout.stride
  guard raw_size == expected.reinterpret_as_uint() else {
    raise Invalid(
      "uncompressed size: expected \{expected} bytes, got \{raw_size}",
    )
  }
  let available = input.length() - 8
  guard compressed_size == available.reinterpret_as_uint() else {
    let why = if compressed_size > available.reinterpret_as_uint() {
      "TruncatedPayload"
    } else {
      "TrailingData"
    }
    raise Invalid(
      "\{why}: expected \{compressed_size} compressed bytes, got \{available}",
    )
  }
  let planes = lzf_decode(input[8:], expected)
  let records = FixedArray::make(expected, b'\x00')
  for field in meta.layout.fields() {
    let width = field.count * field.scalar.size()
    let plane = field.offset * meta.points
    for point in 0..<meta.points {
      records.blit_from_bytes(
        point * meta.layout.stride + field.offset,
        planes,
        plane + point * width,
        width,
      )
    }
  }
  decode_binary(meta, Bytes::from_array(records[:])[:])
}
