///|
priv struct LodAxes {
  x : Field
  y : Field
  z : Field
}

///|
fn lod_axes(layout : Layout) -> LodAxes raise PcdError {
  let coordinate = name => {
    guard layout.field(name) is Some(field) && field.count == 1 else {
      raise Invalid("LOD: expected scalar coordinate \{name}")
    }
    field
  }
  { x: coordinate("x"), y: coordinate("y"), z: coordinate("z"), }
}

///|
priv struct LodReader {
  x : (Int32) -> Double
  y : (Int32) -> Double
  z : (Int32) -> Double
}

///|
#cfg(target="js")
extern "js" fn lod_axis_reader_js(
  bytes : Bytes,
  start : Int32,
  length : Int32,
  offset : Int32,
  scalar : Int32,
) -> (Int32) -> Double =
  #|(bytes, start, length, offset, scalar) => {
  #|  const data = new DataView(bytes.buffer, bytes.byteOffset + start, length);
  #|  switch (scalar) {
  #|    case 0: return base => data.getInt8(base + offset);
  #|    case 1: return base => data.getUint8(base + offset);
  #|    case 2: return base => data.getInt16(base + offset, true);
  #|    case 3: return base => data.getUint16(base + offset, true);
  #|    case 4: return base => data.getInt32(base + offset, true);
  #|    case 5: return base => data.getUint32(base + offset, true);
  #|    case 6: return base => data.getFloat32(base + offset, true);
  #|    case 7: return base => data.getFloat64(base + offset, true);
  #|  }
  #|}

///|
#cfg(target="js")
fn lod_axis_reader(data : BytesView, axis : Field) -> (Int32) -> Double {
  let scalar = match axis.scalar {
    I8 => 0
    U8 => 1
    I16 => 2
    U16 => 3
    I32 => 4
    U32 => 5
    F32 => 6
    F64 => 7
  }
  lod_axis_reader_js(
    data.data(),
    data.start_offset(),
    data.length(),
    axis.offset,
    scalar,
  )
}

///|
#cfg(not(target="js"))
fn lod_axis_reader(data : BytesView, axis : Field) -> (Int32) -> Double {
  base => load_numeric(data, base + axis.offset, axis.scalar)
}

///|
fn LodAxes::reader(self : LodAxes, data : BytesView) -> LodReader {
  {
    x: lod_axis_reader(data, self.x),
    y: lod_axis_reader(data, self.y),
    z: lod_axis_reader(data, self.z),
  }
}

///|
#cfg(target="js")
extern "js" fn lod_copy_bytes(
  bytes : Bytes,
  start : Int32,
  length : Int32,
) -> Bytes =
  #|(bytes, start, length) => Uint8Array.prototype.slice.call(bytes, start, start + length)

///|
#cfg(not(target="js"))
fn lod_copy_bytes(bytes : Bytes, start : Int32, length : Int32) -> Bytes {
  Bytes::makei(length, i => bytes[start + i])
}

///|
/// Compute exact finite XYZ bounds of the whole validated block. NaN rows
/// are excluded. Use these bounds to make a spatial index across blocks.
pub fn BinaryBlock::xyz_bounds(
  self : BinaryBlock,
) -> SpatialBounds? raise PcdError {
  let { x: read_x, y: read_y, z: read_z, } = lod_axes(self.layout).reader(
    self.data,
  )
  let stride = self.layout.stride
  let mut x0 = @double.infinity
  let mut y0 = @double.infinity
  let mut z0 = @double.infinity
  let mut x1 = @double.neg_infinity
  let mut y1 = @double.neg_infinity
  let mut z1 = @double.neg_infinity
  for i in 0..<self.points {
    let base = i * stride
    let x = read_x(base)
    let y = read_y(base)
    let z = read_z(base)
    if x == x && y == y && z == z {
      if x <= x0 {
        x0 = x
      }
      if y <= y0 {
        y0 = y
      }
      if z <= z0 {
        z0 = z
      }
      if x >= x1 {
        x1 = x
      }
      if y >= y1 {
        y1 = y
      }
      if z >= z1 {
        z1 = z
      }
    }
  }
  if x0.is_inf() {
    None
  } else {
    Some({ min: (x0, y0, z0), max: (x1, y1, z1), })
  }
}

///|
/// Union two bounds for disjoint or overlapping point sets.
pub fn SpatialBounds::union(
  self : SpatialBounds,
  other : SpatialBounds,
) -> SpatialBounds {
  let (x, y, z) = self.min
  let (a, b, c) = other.min
  let (u, v, w) = self.max
  let (d, e, f) = other.max
  { min: (x.min(a), y.min(b), z.min(c)), max: (u.max(d), v.max(e), w.max(f)), }
}

///|
priv struct LodSample {
  index : Int32
  position : (Double, Double, Double)
  bytes : Bytes
}

///|
/// Build a bounded spatial sample index from one ordered stream of validated
/// blocks. Each occupied voxel keeps its first original record.
pub struct LodBuilder {
  priv layout : Layout
  priv axes : LodAxes
  priv bounds : SpatialBounds
  priv magnitude : Double
  priv span : Double
  priv low : (Double, Double, Double)
  priv limit : Int32
  priv mut depth : Int32
  priv mut next : Int32
  priv mut samples : Array[(Int32, LodSample)]
  priv mut keys : FixedArray[Int32]
  priv recent : FixedArray[Int32]
  priv morton : FixedArray[Int32]
  priv mut finalized : Bool
}

///|
#cfg(target="js")
extern "js" fn lod_keys(capacity : Int32) -> FixedArray[Int32] =
  #|capacity => new Int32Array(capacity).fill(-1)

///|
#cfg(not(target="js"))
fn lod_keys(capacity : Int32) -> FixedArray[Int32] {
  FixedArray::make(capacity, -1)
}

///|
/// The bounds must enclose all finite XYZ rows. Supply 1..262144 samples,
/// with at most 32 MiB of retained record payload.
pub fn lod_builder(
  layout : Layout,
  bounds : SpatialBounds,
  samples : Int32,
) -> LodBuilder raise PcdError {
  guard samples >= 1 && samples <= 262144 && samples <= 33554432 / layout.stride else {
    raise Limit("LOD: sample budget must fit 262144 rows and 32 MiB of records")
  }
  let (x, y, z) = bounds.min
  let (u, v, w) = bounds.max
  let magnitude = x
    .abs()
    .max(y.abs())
    .max(z.abs())
    .max(u.abs())
    .max(v.abs())
    .max(w.abs())
  guard !magnitude.is_inf() && x <= u && y <= v && z <= w else {
    raise Invalid("LOD: expected ordered finite XYZ bounds")
  }
  let magnitude = if magnitude == 0.0 { 1.0 } else { magnitude }
  let low = (x / magnitude, y / magnitude, z / magnitude)
  let (a, b, c) = low
  let span = (u / magnitude - a).max(v / magnitude - b).max(w / magnitude - c)
  // Membership only. Keys are nonnegative 30-bit Morton codes, and a
  // half-full power-of-two table needs at most 524288 Int32 entries.
  let mut capacity = 2
  while capacity < 2 * samples {
    capacity *= 2
  }
  {
    layout,
    axes: lod_axes(layout),
    bounds,
    magnitude,
    low,
    span: if span == 0.0 {
      1.0
    } else {
      span
    },
    limit: samples,
    depth: 10,
    next: 0,
    samples: [],
    keys: lod_keys(capacity),
    recent: FixedArray::make(if samples >= 16384 { 16384 } else { 256 }, -1),
    // Build only on demand, after scanning. The initial preview pays nothing.
    morton: FixedArray::makei(1024, morton_part),
    finalized: false,
  }
}

///|
// Spread the 10-bit cell coordinate into the corresponding Morton bits.
fn morton_part(x : Int32) -> Int32 {
  let x = (x | (x << 16)) & 0x030000ff
  let x = (x | (x << 8)) & 0x0300f00f
  let x = (x | (x << 4)) & 0x030c30c3
  (x | (x << 2)) & 0x09249249
}

///|
fn lod_cell(
  value : Double,
  low : Double,
  magnitude : Double,
  span : Double,
) -> Int32 {
  ((value / magnitude - low) / span * 1024.0).to_int().min(1023).max(0)
}

///|
// Return either the key's current slot or an empty one. An odd step
// visits every slot. Compare full keys even when the hashes coincide.
fn lod_slot(keys : FixedArray[Int32], key : Int32) -> Int32 {
  let mask = keys.length() - 1
  let mix = (key ^ (key >> 16)) * 0x45d9f3b
  let mut slot = (mix ^ (mix >> 16)) & mask
  let step = ((key << 1) | 1) & mask
  while keys[slot] != -1 && keys[slot] != key {
    slot = (slot + step) & mask
  }
  slot
}

///|
fn LodBuilder::collapse(self : LodBuilder) -> Unit {
  // Samples are appended in original point order. Stable compaction
  // keeps the earliest child for every parent, including across blocks.
  let keys = self.keys
  keys.fill(-1)
  let rows = self.samples
  let mut count = 0
  for i in 0..<rows.length() {
    let (key, sample) = rows[i]
    let parent = key >> 3
    let slot = lod_slot(keys, parent)
    if keys[slot] == -1 {
      keys[slot] = parent
      rows[count] = (parent, sample)
      count += 1
    }
  }
  while rows.length() > count {
    // A JS array can keep slots beyond its logical length alive.
    rows[rows.length() - 1] = rows[0]
    ignore(rows.pop())
  }
  self.recent.fill(-1)
  self.depth -= 1
}

///|
// Keep record allocation and table updates off the common recent-hit path.
// Recheck the parent after each depth change, including at the sample limit.
fn LodBuilder::insert(
  self : LodBuilder,
  cell : Int32,
  index : Int32,
  data : Bytes,
  offset : Int32,
  x : Double,
  y : Double,
  z : Double,
) -> Unit {
  let mut key = cell
  while true {
    let slot = lod_slot(self.keys, key)
    if self.keys[slot] == key {
      break
    }
    if self.samples.length() < self.limit {
      // Keep an independent copy even if the caller reuses its buffer.
      let bytes = lod_copy_bytes(data, offset, self.layout.stride)
      self.keys[slot] = key
      self.samples.push((key, { index, position: (x, y, z), bytes, }))
      break
    }
    self.collapse()
    key = key >> 3
  }
  self.recent[key & (self.recent.length() - 1)] = key
}

///|
/// Read XYZ directly from the original packed records. Feed contiguous blocks
/// in source order starting at zero. On error, discard this builder.
pub fn LodBuilder::add(
  self : LodBuilder,
  block : BinaryBlock,
) -> Unit raise PcdError {
  guard !self.finalized &&
    block.first_point == self.next &&
    block.layout.fields() == self.layout.fields() else {
    raise Invalid(
      "LOD: builder finalized, block out of order, or layout changed",
    )
  }
  let (x0, y0, z0) = self.bounds.min
  let (x1, y1, z1) = self.bounds.max
  let (a, b, c) = self.low
  let stride = self.layout.stride
  let { x: read_x, y: read_y, z: read_z, } = self.axes.reader(block.data)
  let data = block.data.data()
  let offset = block.data.start_offset()
  let morton = self.morton
  let recent = self.recent
  let mask = recent.length() - 1
  let magnitude = self.magnitude
  let span = self.span
  let mut shift = (10 - self.depth) * 3
  for i in 0..<block.points {
    let j = i * stride
    let x = read_x(j)
    let y = read_y(j)
    let z = read_z(j)
    if x != x || y != y || z != z {
      continue
    }
    guard x0 <= x && x <= x1 && y0 <= y && y <= y1 && z0 <= z && z <= z1 else {
      raise Invalid(
        "LOD: coordinates outside bounds at point \{block.first_point+i+1}",
      )
    }
    let cell = morton[lod_cell(x, a, magnitude, span)] |
      (morton[lod_cell(y, b, magnitude, span)] << 1) |
      (morton[lod_cell(z, c, magnitude, span)] << 2)
    let key = cell >> shift
    if recent[key & mask] != key {
      self.insert(key, block.first_point + i, data, offset + j, x, y, z)
      shift = (10 - self.depth) * 3
    }
  }
  self.next += block.points
}

///|
priv struct LodNode {
  bounds : SpatialBounds
  first : LodSample
  children : Array[LodNode]
}

///|
fn lod_node(
  rows : Array[(Int32, LodSample)],
  start : Int32,
  end : Int32,
  depth : Int32,
) -> LodNode {
  let (_, first) = rows[start]
  if end - start == 1 {
    return lod_leaf(first)
  }
  let shift = (depth - 1) * 3
  let (lo, _) = rows[start]
  let (hi, _) = rows[end - 1]
  if lo >> shift == hi >> shift {
    return lod_node(rows, start, end, depth - 1)
  }
  let children : Array[LodNode] = []
  let mut from = start
  while from < end {
    let (key, _) = rows[from]
    let mut to = from + 1
    while to < end {
      let (next, _) = rows[to]
      if key >> shift != next >> shift {
        break
      }
      to += 1
    }
    children.push(lod_node(rows, from, to, depth - 1))
    from = to
  }
  lod_branch(children)
}

///|
fn lod_leaf(first : LodSample) -> LodNode {
  {
    bounds: { min: first.position, max: first.position, },
    first,
    children: [],
  }
}

///|
fn lod_branch(children : Array[LodNode]) -> LodNode {
  let mut bounds = children[0].bounds
  let mut first = children[0].first
  for child in children {
    bounds = bounds.union(child.bounds)
    if child.first.index < first.index {
      first = child.first
    }
  }
  { bounds, first, children, }
}

///|
/// Octree of representative records. A level can be rendered without revisiting
/// the source. Coarser nodes reuse existing leaf records.
pub struct LodTree {
  samples : Int32
  depth : Int32
  priv root : LodNode
  priv layout : Layout
  priv points : Int32
}

///|
/// Finalize after the expected last record. Releases the builder's lookup table.
pub fn LodBuilder::finish(
  self : LodBuilder,
  points : Int32,
) -> LodTree raise PcdError {
  guard !self.finalized && points == self.next else {
    raise Invalid("LOD: missing records or builder already finalized")
  }
  guard self.samples.length() > 0 else {
    raise Unsupported("LOD: no finite XYZ records")
  }
  let rows = self.samples
  self.samples = []
  self.keys = []
  rows.sort_by((a, b) => a.0.compare(b.0))
  self.finalized = true
  {
    samples: rows.length(),
    depth: self.depth,
    root: lod_node(rows, 0, rows.length(), self.depth),
    layout: self.layout,
    points,
  }
}

///|
priv struct LodCandidate {
  score : Double
  node : LodNode
}

///|
impl Compare for LodCandidate with fn compare(self, other) {
  let by_score = self.score.compare(other.score)
  if by_score == 0 {
    other.node.first.index.compare(self.node.first.index)
  } else {
    by_score
  }
}

///|
impl Eq for LodCandidate with fn equal(self, other) {
  self.node.first.index == other.node.first.index && self.score == other.score
}

///|
/// A view's complete packed records, with their original zero-based point
/// numbers sorted in input order. Empty views are allowed.
pub struct LodView {
  indexes : Array[Int32]
  records : Bytes
}

///|
/// Score each node by its projected size. Negative scores exclude a whole
/// node, zero scores keep its representative, and positive scores request
/// refinement in descending order until the point or byte budget is reached.
pub fn LodTree::view(
  self : LodTree,
  limit : Int32,
  score : (SpatialBounds) -> Double,
) -> LodView raise PcdError {
  let stride = self.layout.stride
  guard limit >= 1 && limit <= 262144 && limit <= 8388608 / stride else {
    raise Limit("LOD: view budget must fit 262144 rows and 8 MiB of records")
  }
  let pending : @priority_queue.PriorityQueue[LodCandidate] = Default::default()
  let root_score = score(self.root.bounds)
  if root_score >= 0.0 {
    pending.push({ score: root_score, node: self.root, })
  }
  let rows = []
  while pending.pop() is Some(candidate) {
    let node = candidate.node
    if candidate.score > 0.0 && !node.children.is_empty() {
      let visible = []
      for child in node.children {
        let priority = score(child.bounds)
        if priority >= 0.0 {
          visible.push({ score: priority, node: child, })
        }
      }
      if visible.length() + pending.length() + rows.length() <= limit {
        for child in visible {
          pending.push(child)
        }
        continue
      }
    }
    rows.push(node.first)
  }
  rows.sort_by((a, b) => a.index.compare(b.index))
  let buffer = @buffer.Buffer(capacity=rows.length() * stride)
  let indexes = []
  for row in rows {
    indexes.push(row.index)
    buffer.write_bytesview(row.bytes[:])
  }
  { indexes, records: buffer.to_bytes(), }
}
