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
/// Summarize each component of a named field over all points. NaNs are
/// counted separately and excluded from bounds. Signed zeros sort -0 before +0.
pub fn Cloud::field_stats(
  self : Cloud,
  name : String,
) -> ArrayView[ComponentStats] raise PcdError {
  guard self.meta.layout.field(name) is Some(field) else {
    raise Invalid("unknown field: \{name}")
  }
  let ranges = Array::makei(field.count, _ => {
    finite_count: 0,
    minimum: 0.0,
    maximum: 0.0,
  })
  let size = field.scalar.size()
  for point in 0..<self.meta.points {
    let start = point * self.meta.layout.stride + field.offset
    for component, range in ranges {
      let value = match
        load_value(self.data, start + component * size, field.scalar) {
        Signed(x) => x.to_double()
        Unsigned(x) => x.to_double()
        Single(x) => x.to_double()
        Real(x) => x
      }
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
  let stats : Array[ComponentStats] = ranges.map(range => {
    let bounds = if range.finite_count == 0 {
      None
    } else {
      Some((range.minimum, range.maximum))
    }
    {
      finite_count: range.finite_count,
      nan_count: self.meta.points - range.finite_count,
      bounds,
    }
  })
  stats[:]
}
