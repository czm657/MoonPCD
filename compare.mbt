///|
/// Differences are ordered by shape, viewpoint, field declarations, then
/// point, field and component. Each entry gives the expected value first.
/// All indexes are zero-based. With named comparison, a declaration index
/// is from the expected cloud when present and from the actual cloud otherwise.
#derive(@debug.Debug)
pub(all) enum Difference {
  Shape((Int32, Int32), (Int32, Int32))
  Viewpoint(Int32, Double, Double)
  FieldDeclaration(Int32, Field?, Field?)
  Component(Int32, Field, Int32, Value, Value)
}

///|
/// The count includes differences omitted from details. points_compared is
/// false if point counts or the requested field declarations do not match.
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
/// Set by_name to ignore field order while checking names, types and counts.
pub fn Cloud::compare(
  self : Cloud,
  actual : Cloud,
  max_details~ : Int32 = 20,
  by_name~ : Bool = false,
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
  let pairs : Array[(Field, Field)] = []
  let mut same_offsets = true
  let slots = if by_name {
    expected_fields.length()
  } else {
    expected_fields.length().max(actual_fields.length())
  }
  for i in 0..<slots {
    let x = expected_fields.get(i)
    let y = if by_name {
      actual_meta.layout.field(expected_fields[i].name)
    } else {
      actual_fields.get(i)
    }
    // Offsets are derived from preceding declarations and aren't compared here.
    if x is Some(a) &&
      y is Some(b) &&
      (a.name, a.scalar, a.count) == (b.name, b.scalar, b.count) {
      pairs.push((a, b))
      same_offsets = same_offsets && a.offset == b.offset
      continue
    }
    difference_count += 1
    if details.length() < max_details {
      details.push(FieldDeclaration(i, x, y))
    }
  }
  if by_name {
    for i, field in actual_fields {
      if expected_meta.layout.field(field.name) is None {
        difference_count += 1
        if details.length() < max_details {
          details.push(FieldDeclaration(i, None, Some(field)))
        }
      }
    }
  }
  let points_compared = pairs.length() == expected_fields.length() &&
    pairs.length() == actual_fields.length() &&
    expected_meta.points == actual_meta.points
  if points_compared && (!same_offsets || self.data != actual.data) {
    for point in 0..<expected_meta.points {
      // Compatible declarations have the same stride even after reordering.
      let base = point * expected_meta.layout.stride
      for (expected_field, actual_field) in pairs {
        let scalar = expected_field.scalar
        for component in 0..<expected_field.count {
          let start = base + component * scalar.size()
          let x = load_value(self.data, start + expected_field.offset, scalar)
          let y = load_value(actual.data, start + actual_field.offset, scalar)
          if !same_component(x, y) {
            difference_count += 1
            if details.length() < max_details {
              details.push(Component(point, expected_field, component, x, y))
            }
          }
        }
      }
    }
  }
  { difference_count, details: details[:], points_compared, }
}
