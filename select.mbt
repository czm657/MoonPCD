///|
/// Keep complete fields in the requested order and repack their offsets.
/// Names are case-sensitive and must be unique. Dimensions, viewpoint, point
/// order and component bits (including binary NaN payloads) are preserved.
pub fn Cloud::select_fields(
  self : Cloud,
  names : ArrayView[String],
) -> Cloud raise PcdError {
  guard names.length() <= 256 else { raise Limit("more than 256 fields") }
  let specs = []
  let ranges = []
  for name in names {
    guard self.meta.layout.field(name) is Some(field) else {
      raise Invalid("unknown field: \{name}")
    }
    specs.push((name, field.scalar, field.count))
    ranges.push(
      (field.offset, field.offset + field.scalar.size() * field.count),
    )
  }
  let selected = layout(specs)
  let meta = { ..self.meta, layout: selected, }
  let out = @buffer.Buffer(capacity=meta.points * selected.stride)
  for point in 0..<meta.points {
    let base = point * self.meta.layout.stride
    for (start, end) in ranges {
      out.write_bytesview(self.data[base + start:base + end])
    }
  }
  { meta, data: out.to_bytes()[:], }
}
