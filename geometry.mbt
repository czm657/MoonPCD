///|
priv struct GeometryPoint {
  xyz : (Double, Double, Double)
  index : Int32
}

///|
priv struct GeometryDistance {
  band : Int32
  square : Double
}

///|
fn geometry_distance(
  a : (Double, Double, Double),
  b : (Double, Double, Double),
) -> GeometryDistance {
  let (x, y, z) = a
  let (u, v, w) = b
  let dx = x - u
  let dy = y - v
  let dz = z - w
  let square = norm_squared(dx, dy, dz)
  if square < 1.0e-270 {
    let up = 4.149515568880993e180
    { band: -1, square: norm_squared(dx * up, dy * up, dz * up), }
  } else if square > 1.0e270 {
    let down = 2.409919865102884e-181
    {
      band: 1,
      square: norm_squared(
        x * down - u * down,
        y * down - v * down,
        z * down - w * down,
      ),
    }
  } else {
    { band: 0, square, }
  }
}

///|
fn GeometryDistance::compare(
  self : GeometryDistance,
  other : GeometryDistance,
) -> Int32 {
  if self.band == other.band {
    self.square.compare(other.square)
  } else {
    self.band.compare(other.band)
  }
}

///|
fn GeometryDistance::length(self : GeometryDistance) -> Double {
  let d = self.square.sqrt()
  match self.band {
    -1 => d * 2.409919865102884e-181
    1 => d * 4.149515568880993e180
    _ => d
  }
}

///|
fn geometry_box_distance(
  a : SpatialBounds,
  b : SpatialBounds,
) -> GeometryDistance {
  let (x, y, z) = a.min
  let (u, v, w) = a.max
  let (bx, by, bz) = b.min
  let (ex, ey, ez) = b.max
  let x0 = closest_on_axis(bx, x, u)
  let y0 = closest_on_axis(by, y, v)
  let z0 = closest_on_axis(bz, z, w)
  geometry_distance(
    (x0, y0, z0),
    (
      closest_on_axis(x0, bx, ex),
      closest_on_axis(y0, by, ey),
      closest_on_axis(z0, bz, ez),
    ),
  )
}

///|
fn geometry_point_floor(
  point : GeometryPoint,
  bounds : SpatialBounds,
) -> GeometryDistance {
  let (x, y, z) = point.xyz
  let (u, v, w) = bounds.min
  let (a, b, c) = bounds.max
  geometry_distance(
    point.xyz,
    (
      closest_on_axis(x, u, a),
      closest_on_axis(y, v, b),
      closest_on_axis(z, w, c),
    ),
  )
}

///|
fn geometry_axis(point : GeometryPoint, axis : Int32) -> Double {
  let (x, y, z) = point.xyz
  match axis {
    0 => x
    1 => y
    _ => z
  }
}

///|
fn geometry_point_order(
  a : GeometryPoint,
  b : GeometryPoint,
  axis : Int32,
) -> Int32 {
  let c = geometry_axis(a, axis).compare(geometry_axis(b, axis))
  if c == 0 {
    a.index.compare(b.index)
  } else {
    c
  }
}

///|
fn geometry_partition(
  rows : Array[GeometryPoint],
  first : Int32,
  end : Int32,
  mid : Int32,
  axis : Int32,
) -> Unit {
  let mut lo = first
  let mut hi = end - 1
  for _ in 0..<32 {
    if lo >= hi {
      return
    }
    let pivot = rows[lo + (hi - lo) / 2]
    let mut i = lo
    let mut j = hi
    while i <= j {
      while geometry_point_order(rows[i], pivot, axis) < 0 {
        i += 1
      }
      while geometry_point_order(rows[j], pivot, axis) > 0 {
        j -= 1
      }
      if i <= j {
        let row = rows[i]
        rows[i] = rows[j]
        rows[j] = row
        i += 1
        j -= 1
      }
    }
    if mid <= j {
      hi = j
    } else if mid >= i {
      lo = i
    } else {
      return
    }
  }
  // A bounded fallback for adversarial pivot order.
  let tail = Array::makei(hi - lo + 1, i => rows[lo + i])
  tail.sort_by((a, b) => geometry_point_order(a, b, axis))
  for i, row in tail {
    rows[lo + i] = row
  }
}

///|
priv struct GeometryNode {
  bounds : SpatialBounds
  first : GeometryPoint
  offset : Int32
  end : Int32
  children : (GeometryNode, GeometryNode)?
}

///|
fn geometry_node(
  rows : Array[GeometryPoint],
  lo : Int32,
  hi : Int32,
) -> GeometryNode {
  let mut first = rows[lo]
  let (x, y, z) = first.xyz
  let mut xmin = x
  let mut ymin = y
  let mut zmin = z
  let mut xmax = x
  let mut ymax = y
  let mut zmax = z
  for i in (lo + 1)..<hi {
    let row = rows[i]
    let (x, y, z) = row.xyz
    xmin = xmin.min(x)
    ymin = ymin.min(y)
    zmin = zmin.min(z)
    xmax = xmax.max(x)
    ymax = ymax.max(y)
    zmax = zmax.max(z)
    if row.index < first.index {
      first = row
    }
  }
  let bounds = { min: (xmin, ymin, zmin), max: (xmax, ymax, zmax), }
  let children = if hi - lo <= 16 || bounds.min == bounds.max {
    None
  } else {
    let x = xmax - xmin
    let y = ymax - ymin
    let z = zmax - zmin
    let axis = if x >= y && x >= z { 0 } else if y >= z { 1 } else { 2 }
    let mid = lo + (hi - lo) / 2
    geometry_partition(rows, lo, hi, mid, axis)
    Some((geometry_node(rows, lo, mid), geometry_node(rows, mid, hi)))
  }
  { bounds, first, offset: lo, end: hi, children, }
}

///|
/// The maximum records in one query batch or one in-memory target tree.
pub let geometry_batch_rows : Int32 = 131072

///|
/// KD tree of every finite XYZ record in a validated target interval.
/// It holds Double coordinate values and original point numbers.
pub struct GeometryTarget {
  first_point : Int32
  points : Int32
  priv layout : Layout
  priv rows : Array[GeometryPoint]
  priv root : GeometryNode?
}

///|
fn geometry_points(block : BinaryBlock) -> Array[GeometryPoint] raise PcdError {
  guard block.points <= geometry_batch_rows else {
    raise Limit("geometry: at most 131072 records in one batch")
  }
  let reader = lod_axes(block.layout).reader(block.data)
  let stride = block.layout.stride
  let rows = Array(capacity=block.points)
  for i in 0..<block.points {
    let p = i * stride
    let x = (reader.x)(p)
    let y = (reader.y)(p)
    let z = (reader.z)(p)
    if x == x && y == y && z == z {
      rows.push({ xyz: (x, y, z), index: block.first_point + i, })
    }
  }
  rows
}

///|
pub fn geometry_target(block : BinaryBlock) -> GeometryTarget raise PcdError {
  let rows = geometry_points(block)
  let root = if rows.is_empty() {
    None
  } else {
    Some(geometry_node(rows, 0, rows.length()))
  }
  {
    first_point: block.first_point,
    points: block.points,
    layout: block.layout,
    rows,
    root,
  }
}

///|
priv struct GeometryBest {
  mut index : Int32
  mut key : GeometryDistance
}

///|
fn GeometryBest::allows(
  self : GeometryBest,
  floor : GeometryDistance,
  min_index : Int32,
) -> Bool {
  let cmp = floor.compare(self.key)
  self.index < 0 || cmp < 0 || (cmp == 0 && min_index < self.index)
}

///|
fn GeometryBest::inspect(
  self : GeometryBest,
  origin : GeometryPoint,
  other : GeometryPoint,
) -> Unit {
  let key = geometry_distance(origin.xyz, other.xyz)
  if self.allows(key, other.index) {
    self.index = other.index
    self.key = key
  }
}

///|
fn geometry_search(
  node : GeometryNode,
  rows : Array[GeometryPoint],
  origin : GeometryPoint,
  result : GeometryBest,
  floor : GeometryDistance,
) -> Unit {
  if !result.allows(floor, node.first.index) {
    return
  }
  if node.children is Some((a, b)) {
    let fa = geometry_point_floor(origin, a.bounds)
    let fb = geometry_point_floor(origin, b.bounds)
    let cmp = fa.compare(fb)
    if cmp < 0 || (cmp == 0 && a.first.index < b.first.index) {
      geometry_search(a, rows, origin, result, fa)
      geometry_search(b, rows, origin, result, fb)
    } else {
      geometry_search(b, rows, origin, result, fb)
      geometry_search(a, rows, origin, result, fa)
    }
  } else if node.bounds.min == node.bounds.max {
    result.inspect(origin, node.first)
  } else {
    for i in node.offset..<node.end {
      result.inspect(origin, rows[i])
    }
  }
}

///|
priv struct GeometryCandidate {
  first : Int32
  count : Int32
  lower : GeometryDistance
}

///|
/// Exact streaming search for the finite records of one source batch.
/// Target intervals are visited in increasing conservative lower bound order.
pub struct GeometryQuery {
  priv source_first : Int32
  priv source_points : Int32
  priv rows : Array[GeometryPoint]
  priv best : Array[GeometryBest]
  priv file : BinaryFile
  priv candidates : Array[GeometryCandidate]
  priv mut cursor : Int32
  priv mut consumed : Int32
  priv mut worst : GeometryDistance?
  priv mut finished : Bool
}

///|
pub fn geometry_query(
  source : BinaryBlock,
  target : IndexDirectory,
) -> GeometryQuery raise PcdError {
  guard target.next == target.file.meta.points else {
    raise Invalid("geometry: target directory is incomplete")
  }
  let rows = geometry_points(source)
  let candidates = []
  if source.xyz_bounds() is Some(bounds) {
    for block in target.blocks {
      if block.box is Some(box) {
        candidates.push({
          first: block.first,
          count: block.points,
          lower: geometry_box_distance(bounds, box),
        })
      }
    }
    candidates.sort_by((a, b) => {
      let order = a.lower.compare(b.lower)
      if order == 0 {
        a.first.compare(b.first)
      } else {
        order
      }
    })
  }
  let best = Array::makei(rows.length(), _ => {
    index: -1,
    key: { band: 0, square: 0.0, },
  })
  {
    source_first: source.first_point,
    source_points: source.points,
    rows,
    best,
    file: target.file,
    candidates,
    cursor: 0,
    consumed: 0,
    worst: None,
    finished: false,
  }
}

///|
/// The next required original byte interval. None means the batch is exact.
pub fn GeometryQuery::next(self : GeometryQuery) -> BinaryRange? raise PcdError {
  if self.cursor >= self.candidates.length() {
    return None
  }
  let block = self.candidates[self.cursor]
  if self.worst is Some(distance) && block.lower.compare(distance) > 0 {
    return None
  }
  let first = block.first + self.consumed
  let count = geometry_batch_rows.min(block.count - self.consumed)
  Some(self.file.range(first, count))
}

///|
/// Apply the tree for the current required interval. Hosts may reuse this
/// target tree across source batches without rereading its source bytes.
pub fn GeometryQuery::add(
  self : GeometryQuery,
  tree : GeometryTarget,
) -> Unit raise PcdError {
  guard self.next() is Some(range) &&
    range.first_point == tree.first_point &&
    range.points == tree.points &&
    self.file.meta.layout.fields() == tree.layout.fields() else {
    raise Invalid("geometry: target tree does not match the requested interval")
  }
  if tree.root is Some(root) {
    let mut worst = { band: -1, square: 0.0, }
    for i, row in self.rows {
      let best = self.best[i]
      geometry_search(
        root,
        tree.rows,
        row,
        best,
        geometry_point_floor(row, root.bounds),
      )
      if best.key.compare(worst) > 0 {
        worst = best.key
      }
    }
    self.worst = Some(worst)
  }
  self.consumed += tree.points
  if self.consumed == self.candidates[self.cursor].count {
    self.cursor += 1
    self.consumed = 0
  }
}

///|
/// Zero-based original point numbers. Invalid XYZ rows have valid=false.
/// A finite nearest distance beyond Double's range sets overflow=true.
/// The absence of a neighbor with valid=true means the target has no finite XYZ.
pub(all) struct GeometryMatch {
  source_point : Int32
  source_xyz : (Double, Double, Double)?
  neighbor : Int32?
  distance : Double?
  valid : Bool
  overflow : Bool
  above : Bool
}

///|
pub struct GeometrySummary {
  threshold : Double
  mut total : Int32
  mut valid : Int32
  mut absent : Int32
  mut above : Int32
  mut overflow : Int32
  mut max_finite : Double?
}

///|
pub fn geometry_summary(threshold : Double) -> GeometrySummary raise PcdError {
  guard threshold >= 0.0 && !threshold.is_inf() else {
    raise Invalid("geometry: threshold must be finite and nonnegative")
  }
  {
    threshold,
    total: 0,
    valid: 0,
    absent: 0,
    above: 0,
    overflow: 0,
    max_finite: None,
  }
}

///|
/// Emit exact results in original source order, including excluded NaN rows.
/// Update a direction tally. Distances above the threshold are counted over
/// all valid source XYZ, with absent neighbors counted separately.
pub fn GeometryQuery::finish(
  self : GeometryQuery,
  summary : GeometrySummary,
  visit : (GeometryMatch) -> Unit,
) -> Unit raise PcdError {
  guard !self.finished &&
    self.next() is None &&
    self.source_points <= 2147483647 - summary.total else {
    raise Invalid("geometry: unfinished, already emitted or oversized query")
  }
  self.finished = true
  let mut i = 0
  for
    source_point in self.source_first..<(self.source_first + self.source_points) {
    summary.total += 1
    if i >= self.rows.length() || self.rows[i].index != source_point {
      visit({
        source_point,
        source_xyz: None,
        neighbor: None,
        distance: None,
        valid: false,
        overflow: false,
        above: false,
      })
      continue
    }
    let xyz = Some(self.rows[i].xyz)
    let best = self.best[i]
    i += 1
    summary.valid += 1
    if best.index < 0 {
      summary.absent += 1
      visit({
        source_point,
        source_xyz: xyz,
        neighbor: None,
        distance: None,
        valid: true,
        overflow: false,
        above: false,
      })
      continue
    }
    let length = best.key.length()
    let overflow = length.is_inf()
    let above = length > summary.threshold
    if above {
      summary.above += 1
    }
    if overflow {
      summary.overflow += 1
    } else {
      summary.max_finite = Some(
        match summary.max_finite {
          None => length
          Some(previous) => previous.max(length)
        },
      )
    }
    visit({
      source_point,
      source_xyz: xyz,
      neighbor: Some(best.index),
      distance: if overflow {
        None
      } else {
        Some(length)
      },
      valid: true,
      overflow,
      above,
    })
  }
}
