///|
/// Inclusive bounds on all records with three finite coordinates in one block.
/// Reuse only with that exact block of the same source and coordinate frame.
#derive(Eq, @debug.Debug)
pub(all) struct SpatialBounds {
  min : (Double, Double, Double)
  max : (Double, Double, Double)
}

///|
priv struct Neighbor {
  mut index : Int32
  mut band : Int32
  mut squared : Double
  mut record : Bytes
  mut pending : Bool
}

///|
/// A bounded max-heap. The root is the worst retained candidate. One scratch
/// entry is reused for every comparison, even on large, unsorted clouds.
pub struct NearestPoints {
  priv center : (Double, Double, Double)
  priv anchor : Int32
  priv heap : Array[Neighbor]
  priv mut size : Int32
  priv mut probe : Neighbor
  priv keep_records : Layout?
}

///|
fn neighbor_slot() -> Neighbor {
  { index: 0, band: 0, squared: 0.0, record: b"", pending: false, }
}

///|
/// Search in stored XYZ coordinates. Pass the finite coordinates of the
/// zero-based anchor and a limit in 1..8192, including the anchor itself.
/// Coincident records remain distinct. The anchor wins ties, then lower
/// source indexes win. Feed disjoint blocks of one source, in any order.
/// Set keep_records to the source layout to retain the complete winning
/// records without a second read. The requested payload must fit in 8 MiB.
pub fn nearest_points(
  center : (Double, Double, Double),
  anchor : Int32,
  limit : Int32,
  keep_records? : Layout,
) -> NearestPoints raise PcdError {
  guard anchor >= 0 && anchor < 2147483647 else {
    raise Invalid("nearest: invalid anchor index \{anchor}")
  }
  guard limit > 0 && limit <= 8192 else {
    raise Invalid("nearest: limit must be in 1..8192")
  }
  if keep_records is Some(layout) && limit > 8388608 / layout.stride {
    raise Limit("nearest: retained records exceed 8 MiB")
  }
  let (x, y, z) = center
  for value in [x, y, z] {
    guard !value.is_nan() && !value.is_inf() else {
      raise Invalid("nearest: anchor coordinates must be finite")
    }
  }
  {
    center,
    anchor,
    keep_records,
    heap: Array::makei(limit, _ => neighbor_slot()),
    size: 0,
    probe: neighbor_slot(),
  }
}

///|
fn Neighbor::better(self : Neighbor, other : Neighbor) -> Bool {
  self.band < other.band ||
  (
    self.band == other.band &&
    (
      self.squared < other.squared ||
      (self.squared == other.squared && self.index < other.index)
    )
  )
}

///|
fn norm_squared(x : Double, y : Double, z : Double) -> Double {
  x * x + y * y + z * z
}

///|
// Rank by squared distance without square roots. For very small or large
// magnitudes, rescale by exact powers of two. The most extreme subnormal
// (2^-1074) still has a normal square after scaling up by 2^600. Scaling
// the large operands BEFORE subtraction also handles opposite F64 maxima.
fn NearestPoints::measure(
  self : NearestPoints,
  index : Int32,
  x : Double,
  y : Double,
  z : Double,
) -> Unit {
  let (cx, cy, cz) = self.center
  let dx = x - cx
  let dy = y - cy
  let dz = z - cz
  let q = norm_squared(dx, dy, dz)
  let key = self.probe
  key.index = index
  if index == self.anchor {
    key.band = -2
    key.squared = 0.0
  } else if q < 1.0e-270 {
    let up = 4.149515568880993e180
    key.band = -1
    key.squared = norm_squared(dx * up, dy * up, dz * up)
  } else if q > 1.0e270 {
    let down = 2.409919865102884e-181
    key.band = 1
    key.squared = norm_squared(
      x * down - cx * down,
      y * down - cy * down,
      z * down - cz * down,
    )
  } else {
    key.band = 0
    key.squared = q
  }
}

///|
fn NearestPoints::retain_probe(self : NearestPoints) -> Bool {
  let heap = self.heap
  let key = self.probe
  let mut slot = 0
  if self.size < heap.length() {
    slot = self.size
    self.size += 1
    self.probe = heap[slot]
    while slot > 0 {
      let parent = (slot - 1) / 2
      if !heap[parent].better(key) {
        break
      }
      heap[slot] = heap[parent]
      slot = parent
    }
  } else {
    if !key.better(heap[0]) {
      return false
    }
    self.probe = heap[0]
    while slot * 2 + 1 < self.size {
      let left = slot * 2 + 1
      let right = left + 1
      let child = if right < self.size && heap[left].better(heap[right]) {
        right
      } else {
        left
      }
      if !key.better(heap[child]) {
        break
      }
      heap[slot] = heap[child]
      slot = child
    }
  }
  heap[slot] = key
  true
}

///|
fn spatial_axis(layout : Layout, name : String) -> Field raise PcdError {
  guard layout.field(name) is Some(field) && field.count == 1 else {
    raise Invalid("nearest: expected scalar coordinate \{name}")
  }
  field
}

///|
/// Accumulate one previously validated block, retaining no borrowed bytes.
/// Ignore rows with NaN coordinates. Return None for an all-NaN block.
/// Bounds cover the whole finite subset, including non-winning records.
pub fn NearestPoints::add(
  self : NearestPoints,
  block : BinaryBlock,
) -> SpatialBounds? raise PcdError {
  if self.keep_records is Some(layout) &&
    layout.fields() != block.layout.fields() {
    raise Invalid("nearest: record layout mismatch")
  }
  let fx = spatial_axis(block.layout, "x")
  let fy = spatial_axis(block.layout, "y")
  let fz = spatial_axis(block.layout, "z")
  let stride = block.layout.stride
  // Reject a mismatched anchor before changing the heap, so callers can
  // retry a corrected block without leaving partial or duplicate results.
  let relative = self.anchor - block.first_point
  if relative >= 0 && relative < block.points {
    let base = relative * stride
    let x = load_numeric(block.data, base + fx.offset, fx.scalar)
    let y = load_numeric(block.data, base + fy.offset, fy.scalar)
    let z = load_numeric(block.data, base + fz.offset, fz.scalar)
    guard (x, y, z) == self.center else {
      raise Invalid(
        "nearest: coordinates differ at anchor point \{self.anchor+1}",
      )
    }
  }
  let mut seen = false
  let mut xmin = 0.0
  let mut xmax = 0.0
  let mut ymin = 0.0
  let mut ymax = 0.0
  let mut zmin = 0.0
  let mut zmax = 0.0
  let pending : Array[Neighbor] = []
  for i in 0..<block.points {
    let start = i * stride
    let x = load_numeric(block.data, start + fx.offset, fx.scalar)
    let y = load_numeric(block.data, start + fy.offset, fy.scalar)
    let z = load_numeric(block.data, start + fz.offset, fz.scalar)
    let index = block.first_point + i
    if x.is_nan() || y.is_nan() || z.is_nan() {
      continue
    }
    if !seen || x < xmin {
      xmin = x
    }
    if !seen || x > xmax {
      xmax = x
    }
    if !seen || y < ymin {
      ymin = y
    }
    if !seen || y > ymax {
      ymax = y
    }
    if !seen || z < zmin {
      zmin = z
    }
    if !seen || z > zmax {
      zmax = z
    }
    seen = true
    // Keep bounds for the whole block even when candidates are far away.
    // Only a full heap with an unscaled cutoff permits this fast rejection.
    // Equality needs the normal anchor and source-order tie breakers.
    if self.size == self.heap.length() && self.heap[0].band == 0 {
      let (cx, cy, cz) = self.center
      if norm_squared(x - cx, y - cy, z - cz) > self.heap[0].squared {
        continue
      }
    }
    self.measure(index, x, y, z)
    let key = self.probe
    if self.retain_probe() && self.keep_records is Some(_) && !key.pending {
      key.pending = true
      pending.push(key)
    }
  }
  // Heap entries rotate through one scratch slot. Copy at most once per
  // changed entry per block, even for input sorted farthest to nearest.
  // Never keep views into a large source buffer after this call returns.
  for key in pending {
    key.pending = false
    if !physical_equal(key, self.probe) {
      let start = (key.index - block.first_point) * stride
      // A full-span BytesView may return its backing Bytes unchanged.
      // A JS caller can reuse a one-row typed array for the next scan.
      key.record = if block.points == 1 {
        Bytes::makei(stride, i => block.data[i])
      } else {
        block.data[start:start + stride].to_owned()
      }
    }
  }
  if self.keep_records is Some(_) {
    self.probe.record = b""
  }
  if seen {
    Some({ min: (xmin, ymin, zmin), max: (xmax, ymax, zmax), })
  } else {
    None
  }
}

///|
fn closest_on_axis(center : Double, low : Double, high : Double) -> Double {
  if center < low {
    low
  } else if center > high {
    high
  } else {
    center
  }
}

///|
/// False rules out an entire block using its closest possible point.
/// Equal distances still need inspection because source order breaks ties.
/// An incomplete heap or malformed bounds never cause pruning.
pub fn NearestPoints::may_match(
  self : NearestPoints,
  bounds : SpatialBounds,
) -> Bool {
  if self.size < self.heap.length() {
    return true
  }
  let (xmin, ymin, zmin) = bounds.min
  let (xmax, ymax, zmax) = bounds.max
  guard xmin <= xmax &&
    ymin <= ymax &&
    zmin <= zmax &&
    !xmin.is_inf() &&
    !ymin.is_inf() &&
    !zmin.is_inf() &&
    !xmax.is_inf() &&
    !ymax.is_inf() &&
    !zmax.is_inf() else {
    return true
  }
  let (x, y, z) = self.center
  // A sentinel earlier than any actual source index retains boundary ties.
  self.measure(
    -1,
    closest_on_axis(x, xmin, xmax),
    closest_on_axis(y, ymin, ymax),
    closest_on_axis(z, zmin, zmax),
  )
  self.probe.better(self.heap[0])
}

///|
/// Copy the retained zero-based indexes in source order, not distance order.
pub fn NearestPoints::indexes(self : NearestPoints) -> Array[Int32] {
  let result = Array::makei(self.size, i => self.heap[i].index)
  result.sort()
  result
}

///|
/// Pack the retained rows in the same source order as indexes().
/// The returned bytes are a snapshot, independent of later additions.
pub fn NearestPoints::records(self : NearestPoints) -> Bytes raise PcdError {
  guard self.keep_records is Some(layout) else {
    raise Invalid("nearest: specify keep_records when creating the query")
  }
  let rows = Array::makei(self.size, i => self.heap[i])
  rows.sort_by((a, b) => a.index.compare(b.index))
  let result = @buffer.Buffer(capacity=self.size * layout.stride)
  for entry in rows {
    result.write_bytesview(entry.record[:])
  }
  result.to_bytes()
}
