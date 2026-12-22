///|
/// Bounds are inclusive and absent when the component contains only NaNs.
/// Double represents the endpoints exactly for every supported scalar type.
#derive(@debug.Debug)
pub struct ComponentStats {
  finite_count : Int32
  nan_count : Int32
  bounds : (Double, Double)?
}

///|
priv struct RangeAccumulator {
  mut finite_count : Int32
  mut minimum : Double
  mut maximum : Double
}

///|
fn range_less(x : Double, y : Double) -> Bool {
  x < y ||
  (x == 0.0 && y == 0.0 && x.reinterpret_as_int64() < y.reinterpret_as_int64())
}

///|
fn component_ranges(field : Field) -> Array[RangeAccumulator] {
  Array::makei(field.count, _ => {
    finite_count: 0,
    minimum: 0.0,
    maximum: 0.0,
  })
}

///|
fn accumulate_ranges(
  ranges : Array[RangeAccumulator],
  field : Field,
  data : BytesView,
  stride : Int32,
  points : Int32,
) -> Unit {
  let size = field.scalar.size()
  for point in 0..<points {
    let start = point * stride + field.offset
    for component, range in ranges {
      let value = load_numeric(data, start + component * size, field.scalar)
      if value.is_nan() {
        continue
      }
      if range.finite_count == 0 || range_less(value, range.minimum) {
        range.minimum = value
      }
      if range.finite_count == 0 || range_less(range.maximum, value) {
        range.maximum = value
      }
      range.finite_count += 1
    }
  }
}

///|
fn range_stats(
  ranges : Array[RangeAccumulator],
  points : Int32,
) -> ArrayView[ComponentStats] {
  let stats : Array[ComponentStats] = ranges.map(range => {
    let bounds = if range.finite_count == 0 {
      None
    } else {
      Some((range.minimum, range.maximum))
    }
    {
      finite_count: range.finite_count,
      nan_count: points - range.finite_count,
      bounds,
    }
  })
  stats[:]
}

///|
/// Summarize each component of a named field over all points. NaNs are
/// counted separately and excluded from bounds. Signed zeros sort -0 before +0.
pub fn Cloud::field_stats(
  self : Cloud,
  name : String,
) -> ArrayView[ComponentStats] raise PcdError {
  guard self.meta.layout.field(name) is Some(field) else {
    raise Invalid("unknown field: \{name}")
  }
  let ranges = component_ranges(field)
  accumulate_ranges(
    ranges,
    field,
    self.data,
    self.meta.layout.stride,
    self.meta.points,
  )
  range_stats(ranges, self.meta.points)
}

///|
pub struct FieldStats {
  field : Field
  components : ArrayView[ComponentStats]
}

///|
/// Accumulate statistics for a stream without retaining its records.
pub struct BinaryStatistics {
  priv meta : Metadata
  priv fields : Array[(Field, Array[RangeAccumulator])]
  priv mut seen : Int32
}

///|
/// Empty names selects all fields. Otherwise results follow the given order.
pub fn binary_statistics(
  meta : Metadata,
  names : ArrayView[String],
) -> BinaryStatistics raise PcdError {
  let fields = []
  if names.is_empty() {
    for field in meta.layout.fields() {
      fields.push((field, component_ranges(field)))
    }
  } else {
    for name in names {
      guard meta.layout.field(name) is Some(field) else {
        raise Invalid("unknown field: \{name}")
      }
      fields.push((field, component_ranges(field)))
    }
  }
  { meta, fields, seen: 0, }
}

///|
/// Consume a validated block in point order.
pub fn BinaryStatistics::add(
  self : BinaryStatistics,
  block : BinaryBlock,
) -> Unit raise PcdError {
  let layout = self.meta.layout
  guard block.first_point == self.seen &&
    block.points <= self.meta.points - self.seen &&
    block.layout.fields() == layout.fields() else {
    raise Invalid(
      "statistics block has unexpected point offset, length or layout",
    )
  }
  for (field, ranges) in self.fields {
    accumulate_ranges(ranges, field, block.data, layout.stride, block.points)
  }
  self.seen += block.points
}

///|
/// Summarize the complete set of blocks. Call BinaryStream::finish on the
/// source to also verify EOF before using the statistics.
pub fn BinaryStatistics::finish(
  self : BinaryStatistics,
) -> ArrayView[FieldStats] raise PcdError {
  guard self.seen == self.meta.points else {
    raise Invalid(
      "statistics require all \{self.meta.points} points, got \{self.seen}",
    )
  }
  let results = self.fields.map(pair => {
    let (field, ranges) = pair
    { field, components: range_stats(ranges, self.seen), }
  })
  results[:]
}
