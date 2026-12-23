///|
// Resolve names and component widths once per cloud or streaming block.
fn range_component(
  layout : Layout,
  name : String,
  component : Int32,
  lower : Double,
  upper : Double,
) -> (Int32, Scalar) raise PcdError {
  guard !lower.is_nan() &&
    !upper.is_nan() &&
    !lower.is_inf() &&
    !upper.is_inf() &&
    lower <= upper else {
    raise Invalid("field range: expected ordered, finite bounds")
  }
  guard layout.field(name) is Some(field) else {
    raise Invalid("field range: unknown field \{name}")
  }
  guard component >= 0 && component < field.count else {
    raise Invalid(
      "field range: component \{component} out of range for \{name}",
    )
  }
  (field.offset + component * field.scalar.size(), field.scalar)
}

///|
/// An inclusive filter on one component. NaNs never match. Numeric comparisons
/// widen the supported scalars exactly. All retained records stay in order.
pub fn Cloud::filter_range(
  self : Cloud,
  name : String,
  lower : Double,
  upper : Double,
  component~ : Int32 = 0,
) -> Cloud raise PcdError {
  let layout = self.meta.layout
  let (offset, scalar) = range_component(layout, name, component, lower, upper)
  self.retain_where(i => {
    let value = load_numeric(self.data, i * layout.stride + offset, scalar)
    lower <= value && value <= upper
  })
}

///|
/// Same field semantics as Cloud::filter_range for a validated streaming block.
/// Return one byte per record, 1 for a match and 0 otherwise.
pub fn BinaryBlock::range_matches(
  self : BinaryBlock,
  name : String,
  lower : Double,
  upper : Double,
  component~ : Int32 = 0,
) -> Bytes raise PcdError {
  let (offset, scalar) = range_component(
    self.layout,
    name,
    component,
    lower,
    upper,
  )
  Bytes::makei(self.points, i => {
    let value = load_numeric(self.data, i * self.layout.stride + offset, scalar)
    if lower <= value && value <= upper {
      b'\x01'
    } else {
      b'\x00'
    }
  })
}

///|
fn Cloud::retain_where(
  self : Cloud,
  predicate : (Int32) -> Bool,
) -> Cloud raise PcdError {
  let total = self.meta.points
  let stride = self.meta.layout.stride
  let out = @buffer.Buffer()
  let mut start = 0
  let mut count = 0
  for i in 0..<total {
    if predicate(i) {
      count += 1
    } else {
      if i > start {
        out.write_bytesview(self.data[start * stride:i * stride])
      }
      start = i + 1
    }
  }
  if count == total {
    return self
  }
  let meta = edited_metadata(self.meta, count)
  if start < total {
    out.write_bytesview(self.data[start * stride:])
  }
  { meta, data: out.to_bytes()[:], }
}

///|
priv struct SpatialRow {
  index : Int32
  x : Double
  y : Double
  z : Double
}

///|
fn xyz_rows(cloud : Cloud, limit : Int32) -> Array[SpatialRow] raise PcdError {
  let points = cloud.meta.points
  guard points <= limit else {
    raise Limit("spatial filter: at most \{limit} input points")
  }
  let layout = cloud.meta.layout
  let x = spatial_axis(layout, "x")
  let y = spatial_axis(layout, "y")
  let z = spatial_axis(layout, "z")
  let rows = []
  for index in 0..<points {
    let start = index * layout.stride
    let px = load_numeric(cloud.data, start + x.offset, x.scalar)
    let py = load_numeric(cloud.data, start + y.offset, y.scalar)
    let pz = load_numeric(cloud.data, start + z.offset, z.scalar)
    if !px.is_nan() && !py.is_nan() && !pz.is_nan() {
      rows.push({ index, x: px, y: py, z: pz, })
    }
  }
  rows
}

///|
fn voxel_coordinate(value : Double, size : Double) -> Int64 raise PcdError {
  let quotient = value / size
  guard quotient.abs() <= 4503599627370496.0 else {
    raise Limit("voxel filter: coordinate / size outside +/-2^52")
  }
  // Division may round a tiny negative ratio to signed zero. Its cell is -1.
  if quotient == 0.0 && value < 0.0 {
    -1L
  } else {
    @double.floor(quotient).to_int64()
  }
}

///|
/// Keep the first original record in each origin-aligned half-open XYZ voxel.
/// Skip NaN coordinates. Limit: 1,000,000 input rows and |coordinate/size| <= 2^52.
pub fn Cloud::voxel_downsample(
  self : Cloud,
  size : Double,
) -> Cloud raise PcdError {
  guard size > 0.0 && !size.is_inf() else {
    raise Invalid("voxel filter: size must be positive and finite")
  }
  let cells : Map[(Int64, Int64, Int64), Bool] = Map([])
  let indices = []
  for row in xyz_rows(self, 1000000) {
    let key = (
      voxel_coordinate(row.x, size),
      voxel_coordinate(row.y, size),
      voxel_coordinate(row.z, size),
    )
    if !cells.contains(key) {
      cells[key] = true
      indices.push(row.index)
    }
  }
  self.filter_points(indices[:], keep=true)
}

///|
priv enum SpatialTree {
  Leaf
  Branch(SpatialRow, Int32, SpatialTree, SpatialTree)
}

///|
fn SpatialRow::axis(self : SpatialRow, axis : Int32) -> Double {
  match axis {
    0 => self.x
    1 => self.y
    _ => self.z
  }
}

///|
fn spatial_tree(rows : Array[SpatialRow], axis : Int32) -> SpatialTree {
  let n = rows.length()
  if n == 0 {
    return Leaf
  }
  rows.sort_by((a, b) => a.axis(axis).compare(b.axis(axis)))
  let mid = n / 2
  let next = (axis + 1) % 3
  Branch(
    rows[mid],
    axis,
    spatial_tree(Array::makei(mid, i => rows[i]), next),
    spatial_tree(Array::makei(n - mid - 1, i => rows[mid + 1 + i]), next),
  )
}

///|
fn SpatialRow::distance(self : SpatialRow, other : SpatialRow) -> Double {
  let dx = self.x - other.x
  let dy = self.y - other.y
  let dz = self.z - other.z
  let scale = dx.abs().max(dy.abs()).max(dz.abs())
  if scale == 0.0 || scale.is_inf() {
    return scale
  }
  if scale >= 1.0e-135 && scale <= 1.0e135 {
    return scale.max(norm_squared(dx, dy, dz).sqrt())
  }
  scale.max(scale * norm_squared(dx / scale, dy / scale, dz / scale).sqrt())
}

///|
priv struct Query {
  mut visits_left : Int32
  mut hits : Int32
  nearest : Array[Double]
  goal : Int32
  radius : Double?
}

///|
fn Query::cutoff(self : Query) -> Double {
  match self.radius {
    Some(radius) => radius
    None =>
      if self.nearest.length() == self.goal {
        self.nearest[self.goal - 1]
      } else {
        @double.infinity
      }
  }
}

///|
fn Query::add(self : Query, distance : Double) -> Unit {
  if distance > self.cutoff() {
    return
  }
  if self.radius is Some(_) {
    self.hits += 1
    return
  }
  let distances = self.nearest
  let mut slot = distances.length()
  if slot < self.goal {
    distances.push(distance)
  } else {
    slot -= 1
  }
  while slot > 0 && distances[slot - 1] > distance {
    distances[slot] = distances[slot - 1]
    slot -= 1
  }
  distances[slot] = distance
}

///|
fn Query::search(
  self : Query,
  tree : SpatialTree,
  target : SpatialRow,
) -> Unit raise PcdError {
  guard tree is Branch(row, axis, left, right) && self.hits < self.goal else {
    return
  }
  guard self.visits_left > 0 else {
    raise Limit(
      "spatial filter: 20 million node visits exceeded; reduce the input or parameters",
    )
  }
  self.visits_left -= 1
  let split = target.axis(axis) - row.axis(axis)
  let (near, far) = if split <= 0.0 { (left, right) } else { (right, left) }
  if target.index != row.index && split.abs() <= self.cutoff() {
    self.add(target.distance(row))
  }
  self.search(near, target)
  if split.abs() <= self.cutoff() {
    self.search(far, target)
  }
}

///|
/// Keep finite XYZ rows with at least min_neighbors *other* records at distance
/// <= radius. Duplicate coordinates count individually.
pub fn Cloud::radius_filter(
  self : Cloud,
  radius : Double,
  min_neighbors : Int32,
) -> Cloud raise PcdError {
  guard radius > 0.0 && !radius.is_inf() && min_neighbors > 0 else {
    raise Invalid(
      "radius filter: expected a positive finite radius and neighbor count",
    )
  }
  let rows = xyz_rows(self, 200000)
  guard min_neighbors < rows.length() else {
    raise Unsupported("radius filter: too few finite XYZ rows")
  }
  let tree = spatial_tree(rows.copy(), 0)
  let query = {
    visits_left: 20000000,
    hits: 0,
    nearest: [],
    goal: min_neighbors,
    radius: Some(radius),
  }
  let indices = []
  for row in rows {
    query.hits = 0
    query.search(tree, row)
    if query.hits == min_neighbors {
      indices.push(row.index)
    }
  }
  self.filter_points(indices[:], keep=true)
}

///|
/// Keep rows whose mean distance to k other finite records is at most the
/// global mean plus sigma times the sample standard deviation. k is 1..64.
/// Use a balanced tree with a 200,000-row and 20-million-visit budget.
pub fn Cloud::statistical_filter(
  self : Cloud,
  k : Int32,
  sigma : Double,
) -> Cloud raise PcdError {
  guard k >= 1 && k <= 64 && sigma >= 0.0 && !sigma.is_inf() else {
    raise Invalid(
      "statistical filter: expected 1..64 neighbors and a finite non-negative multiplier",
    )
  }
  let rows = xyz_rows(self, 200000)
  guard k < rows.length() else {
    raise Unsupported("statistical filter: too few finite XYZ rows")
  }
  let tree = spatial_tree(rows.copy(), 0)
  let query = {
    visits_left: 20000000,
    hits: 0,
    nearest: [],
    goal: k,
    radius: None,
  }
  let averages = []
  let mut scale = 0.0
  for row in rows {
    query.nearest.clear()
    query.search(tree, row)
    let largest = query.nearest[k - 1]
    guard !largest.is_inf() else {
      raise Limit("statistical filter: neighbor distance exceeds Float64 range")
    }
    let mut average = 0.0
    if largest > 0.0 {
      for distance in query.nearest {
        average += distance / largest
      }
      average = average / k.to_double() * largest
    }
    averages.push(average)
    scale = scale.max(average)
  }
  if scale == 0.0 {
    let indices = rows.map(row => row.index)
    return self.filter_points(indices[:], keep=true)
  }
  // Work in [0, 1] to avoid overflow in variance and sums.
  let mut mean = 0.0
  let mut m2 = 0.0
  for i, value in averages {
    let normalized = value / scale
    let delta = normalized - mean
    mean += delta / (i + 1).to_double()
    m2 += delta * (normalized - mean)
  }
  let cutoff = mean +
    sigma * (m2.max(0.0) / (rows.length() - 1).to_double()).sqrt()
  let indices = []
  for i, row in rows {
    if averages[i] / scale <= cutoff {
      indices.push(row.index)
    }
  }
  self.filter_points(indices[:], keep=true)
}
