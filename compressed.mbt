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
  if meta.layout.fields().length() == 1 {
    return decode_binary(meta, planes[:])
  }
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

///|
fn encode_compressed(cloud : Cloud, header : Bytes) -> Bytes {
  let raw = cloud.records()
  let meta = cloud.meta
  let fields = meta.layout.fields()
  let stream = if fields.length() == 1 {
    lzf_encode(raw)
  } else {
    let planes = FixedArray::make(raw.length(), b'\x00')
    for field in fields {
      let width = field.count * field.scalar.size()
      let plane = field.offset * meta.points
      for point in 0..<meta.points {
        let pos = point * meta.layout.stride + field.offset
        planes.blit_from_bytesview(plane + point * width, raw[pos:pos + width])
      }
    }
    lzf_encode(Bytes::from_array(planes[:])[:])
  }
  // The 64 MiB packed limit plus LZF literal overhead and the header fits
  // within the existing 128 MiB file limit and both uint32 size words.
  let output = @buffer.Buffer(capacity=header.length() + 8 + stream.length())
  output.write_bytesview(header[:])
  output.write_uint_le(stream.length().reinterpret_as_uint())
  output.write_uint_le(raw.length().reinterpret_as_uint())
  output.write_bytesview(stream[:])
  output.to_bytes()
}
