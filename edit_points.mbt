///|
fn edited_metadata(
  source : Metadata,
  points : Int32,
) -> Metadata raise PcdError {
  guard points > 0 else {
    raise Unsupported("point edit would leave an empty cloud")
  }
  let meta = { ..source, width: points, height: 1, points, }
  check_cloud_size(meta)
  meta
}

///|
/// Build a DATA binary header for a new, flat sequence of complete records.
/// Keep this file's layout and viewpoint. The caller supplies the payload,
/// which can exceed the resident Cloud limit and is not checked here.
pub fn BinaryFile::header_for_points(
  self : BinaryFile,
  points : Int32,
) -> Bytes raise PcdError {
  guard points > 0 else {
    raise Unsupported("point edit would leave an empty cloud")
  }
  write_header({ ..self.meta, width: points, height: 1, points, }, Binary)
}

///|
/// Remove the given zero-based point indices, or retain only them with
/// keep=true. Order and duplicate indices have no effect. A no-op preserves
/// the original dimensions. Otherwise the result has HEIGHT 1 and keeps the
/// source viewpoint, point order and complete binary records.
pub fn Cloud::filter_points(
  self : Cloud,
  indices : ArrayView[Int32],
  keep~ : Bool = false,
) -> Cloud raise PcdError {
  let total = self.meta.points
  if !keep && indices.length() == 0 {
    return self
  }
  // One bit per source point, independent of the number of duplicate indices.
  let marked = FixedArray::make((total + 7) / 8, b'\x00')
  let mut count = 0
  for i in indices {
    guard i >= 0 && i < total else {
      raise Invalid("point index \{i} outside 0..\{total-1}")
    }
    let mask = 1 << (i % 8)
    let bits = marked[i / 8].to_int()
    if (bits & mask) == 0 {
      marked[i / 8] = (bits | mask).to_byte()
      count += 1
    }
  }
  let points = if keep { count } else { total - count }
  if points == total {
    return self
  }
  let meta = edited_metadata(self.meta, points)
  let stride = meta.layout.stride
  let out = @buffer.Buffer(capacity=points * stride)
  // Copy runs of retained records, avoiding a separate write for each point.
  let mut start = 0
  for i in 0..<total {
    let selected = (marked[i / 8].to_int() & (1 << (i % 8))) != 0
    if selected != keep {
      if start < i {
        out.write_bytesview(self.data[start * stride:i * stride])
      }
      start = i + 1
    }
  }
  if start < total {
    out.write_bytesview(self.data[start * stride:])
  }
  { meta, data: out.to_bytes()[:], }
}

///|
/// Append all records from other in order. The two layouts must agree by
/// field name, type and component count. Preserve the first cloud's field
/// order and viewpoint and set HEIGHT to 1. No registration, coordinate
/// transformation or deduplication is performed.
pub fn Cloud::append_points(
  self : Cloud,
  other : Cloud,
) -> Cloud raise PcdError {
  let fields = self.meta.layout.fields()
  let incoming = other.meta.layout
  guard fields.length() == incoming.fields().length() else {
    raise Invalid("append: different number of fields")
  }
  let ranges = []
  let mut aligned = true
  for field in fields {
    guard incoming.field(field.name) is Some(src) else {
      raise Invalid("append: missing field \{field.name}")
    }
    guard src.scalar == field.scalar && src.count == field.count else {
      raise Invalid("append: type or COUNT mismatch for \{field.name}")
    }
    aligned = aligned && src.offset == field.offset
    ranges.push((src.offset, src.offset + src.scalar.size() * src.count))
  }
  // Each source is a resident cloud of at most 64 MiB, so the sum fits Int32.
  let meta = edited_metadata(self.meta, self.meta.points + other.meta.points)
  let out = @buffer.Buffer(capacity=meta.points * meta.layout.stride)
  out.write_bytesview(self.data)
  if aligned {
    out.write_bytesview(other.data)
  } else {
    for i in 0..<other.meta.points {
      let base = i * incoming.stride
      for (start, end) in ranges {
        out.write_bytesview(other.data[base + start:base + end])
      }
    }
  }
  { meta, data: out.to_bytes()[:], }
}
