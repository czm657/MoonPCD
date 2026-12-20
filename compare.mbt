///|
/// Differences are ordered by shape, viewpoint, field declarations, then
/// point, field and component. Each entry gives the expected value first.
/// All indexes are zero-based.
#derive(@debug.Debug)
pub(all) enum Difference {
  Shape((Int32, Int32), (Int32, Int32))
  Viewpoint(Int32, Double, Double)
  FieldDeclaration(Int32, Field?, Field?)
  Component(Int32, Field, Int32, Value, Value)
}

///|
/// The count includes differences omitted from details. points_compared is
/// false if the point counts or ordered field declarations differ.
pub struct Comparison {
  difference_count : Int32
  details : ArrayView[Difference]
  points_compared : Bool
}

///|
fn same_component(expected : Value, actual : Value) -> Bool {
  match (expected, actual) {
    (Single(x), Single(y)) =>
      x.reinterpret_as_uint() == y.reinterpret_as_uint() ||
      (x.is_nan() && y.is_nan())
    (Real(x), Real(y)) =>
      x.reinterpret_as_uint64() == y.reinterpret_as_uint64() ||
      (x.is_nan() && y.is_nan())
    _ => expected == actual
  }
}

///|
/// Compare decoded clouds independently of their original encoding.
/// Finite floating values are compared bitwise, including signed zero.
/// NaNs match at the same component regardless of payload or sign.
/// A nonpositive max_details retains no details but still counts all differences.
pub fn Cloud::compare(
  self : Cloud,
  actual : Cloud,
  max_details~ : Int32 = 20,
) -> Comparison {
  let expected_meta = self.meta
  let actual_meta = actual.meta
  let details : Array[Difference] = []
  let mut difference_count = 0
  let expected_shape = (expected_meta.width, expected_meta.height)
  let actual_shape = (actual_meta.width, actual_meta.height)
  if expected_shape != actual_shape {
    difference_count += 1
    if details.length() < max_details {
      details.push(Shape(expected_shape, actual_shape))
    }
  }
  let expected_pose = expected_meta.viewpoint()
  let actual_pose = actual_meta.viewpoint()
  for i, x in expected_pose {
    let y = actual_pose[i]
    if x.reinterpret_as_uint64() != y.reinterpret_as_uint64() {
      difference_count += 1
      if details.length() < max_details {
        details.push(Viewpoint(i, x, y))
      }
    }
  }
  let expected_fields = expected_meta.layout.fields()
  let actual_fields = actual_meta.layout.fields()
  let mut same_fields = true
  for i in 0..<expected_fields.length().max(actual_fields.length()) {
    let x = expected_fields.get(i)
    let y = actual_fields.get(i)
    // Offsets are derived from preceding declarations and aren't compared here.
    if x is Some(a) &&
      y is Some(b) &&
      (a.name, a.scalar, a.count) == (b.name, b.scalar, b.count) {
      continue
    }
    same_fields = false
    difference_count += 1
    if details.length() < max_details {
      details.push(FieldDeclaration(i, x, y))
    }
  }
  let points_compared = same_fields &&
    expected_meta.points == actual_meta.points
  if points_compared && self.data != actual.data {
    for point in 0..<expected_meta.points {
      let base = point * expected_meta.layout.stride
      for field in expected_fields {
        for component in 0..<field.count {
          let offset = base + field.offset + component * field.scalar.size()
          let x = load_value(self.data, offset, field.scalar)
          let y = load_value(actual.data, offset, field.scalar)
          if !same_component(x, y) {
            difference_count += 1
            if details.length() < max_details {
              details.push(Component(point, field, component, x, y))
            }
          }
        }
      }
    }
  }
  { difference_count, details: details[:], points_compared, }
}
