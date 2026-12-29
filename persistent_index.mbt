///|
let index_max_blocks = 16384

///|
let index_max_block_bytes = 4194304

///|
let index_max_extra = 20971520

///|
let index_max_bytes = 67108864

///|
fn SpatialBounds::valid_box(self : SpatialBounds) -> Bool {
  let (x, y, z) = self.min
  let (u, v, w) = self.max
  !x.is_inf() &&
  !y.is_inf() &&
  !z.is_inf() &&
  !u.is_inf() &&
  !v.is_inf() &&
  !w.is_inf() &&
  x <= u &&
  y <= v &&
  z <= w
}

///|
fn SpatialBounds::intersects(
  self : SpatialBounds,
  other : SpatialBounds,
) -> Bool {
  let (x, y, z) = self.min
  let (u, v, w) = self.max
  let (a, b, c) = other.min
  let (d, e, f) = other.max
  x <= d && a <= u && y <= e && b <= v && z <= f && c <= w
}

///|
fn SpatialBounds::contains_point(
  self : SpatialBounds,
  point : (Double, Double, Double),
) -> Bool {
  let (x, y, z) = self.min
  let (u, v, w) = self.max
  let (a, b, c) = point
  x <= a && a <= u && y <= b && b <= v && z <= c && c <= w
}

///|
priv struct IndexBlock {
  first : Int32
  points : Int32
  box : SpatialBounds?
}

///|
/// Contiguous source ranges and their exact finite XYZ boxes. A block with
/// no finite XYZ is retained in the directory but cannot match a query.
pub struct IndexDirectory {
  priv file : BinaryFile
  priv blocks : Array[IndexBlock]
  priv mut next : Int32
  priv mut extent : SpatialBounds?
}

///|
pub fn index_directory(file : BinaryFile) -> IndexDirectory raise PcdError {
  ignore(lod_axes(file.meta.layout))
  { file, blocks: [], next: 0, extent: None, }
}

///|
fn IndexDirectory::check_next(
  self : IndexDirectory,
  first : Int32,
  points : Int32,
) -> Unit raise PcdError {
  guard first == self.next &&
    points > 0 &&
    points <= self.file.meta.points - self.next else {
    raise Invalid("空间块目录未连续覆盖原始点序")
  }
  guard self.blocks.length() < index_max_blocks &&
    points <= index_max_block_bytes / self.file.meta.layout.stride else {
    raise Limit("空间块目录最多 16,384 块，每块最多 4 MiB")
  }
}

///|
fn IndexDirectory::append(
  self : IndexDirectory,
  points : Int32,
  box : SpatialBounds?,
) -> Unit {
  self.blocks.push({ first: self.next, points, box, })
  self.next += points
  if box is Some(next) {
    self.extent = Some(
      match self.extent {
        Some(previous) => previous.union(next)
        None => next
      },
    )
  }
}

///|
/// Add one validated source block, in order. Limit each block to 4 MiB.
pub fn IndexDirectory::add(
  self : IndexDirectory,
  block : BinaryBlock,
) -> Unit raise PcdError {
  self.check_next(block.first_point, block.points)
  guard block.layout.fields() == self.file.meta.layout.fields() else {
    raise Invalid("空间块布局与原始文件不一致")
  }
  self.append(block.points, block.xyz_bounds())
}

///|
pub fn IndexDirectory::block_count(self : IndexDirectory) -> Int32 {
  self.blocks.length()
}

///|
/// Return the finite XYZ extent after receiving the whole file.
pub fn IndexDirectory::bounds(self : IndexDirectory) -> SpatialBounds? {
  if self.next == self.file.meta.points {
    self.extent
  } else {
    None
  }
}

///|
/// Return original byte ranges whose boxes intersect a closed query box.
/// Validate each read using BinaryRange::validate, then filter its points.
pub fn IndexDirectory::ranges(
  self : IndexDirectory,
  box : SpatialBounds,
) -> Array[BinaryRange] raise PcdError {
  guard self.next == self.file.meta.points && box.valid_box() else {
    raise Invalid(
      "空间块查询需要完整目录和有限、有序的查询框",
    )
  }
  let result = []
  for block in self.blocks {
    if block.box is Some(bounds) && box.intersects(bounds) {
      result.push(self.file.range(block.first, block.points))
    }
  }
  result
}

///|
/// Return the zero-based source numbers within a closed query box, including
/// duplicate positions. A row with a NaN in any XYZ component never matches.
pub fn BinaryBlock::point_indexes_in(
  self : BinaryBlock,
  box : SpatialBounds,
) -> Array[Int32] raise PcdError {
  guard box.valid_box() else { raise Invalid("查询框必须有限且有序") }
  let { x, y, z, } = lod_axes(self.layout).reader(self.data)
  let indexes = []
  for i in 0..<self.points {
    let p = i * self.layout.stride
    if box.contains_point((x(p), y(p), z(p))) {
      indexes.push(self.first_point + i)
    }
  }
  indexes
}

///|
fn IndexDirectory::box_at(
  self : IndexDirectory,
  point : Int32,
) -> SpatialBounds? {
  let mut lo = 0
  let mut hi = self.blocks.length()
  while lo < hi {
    let mid = lo + (hi - lo) / 2
    if self.blocks[mid].first <= point {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  self.blocks[lo - 1].box
}

///|
/// The complete block directory, a display tree, and opaque host metadata.
/// Before using a restored index, the host must compare the source identity
/// and verify any integrity information in its file envelope.
pub struct SpatialIndex {
  directory : IndexDirectory
  tree : LodTree
  quick : Bytes
  full : Bytes
  modified : Int64
  extra : BytesView
}

///|
let index_magic : Bytes = b"MPCDIDX\x00"

///|
let index_fixed = 128

///|
let index_block_size = 56

///|
fn index_file_size(file : BinaryFile) -> Int64 {
  file.data_offset.to_int64() +
  file.meta.points.to_int64() * file.meta.layout.stride.to_int64()
}

///|
// Bind the parsed schema as well as the raw header. A host can normalize a
// packed-color type declaration while preserving the original header bytes.
fn index_schema(meta : Metadata) -> Bytes {
  let out = @buffer.Buffer()
  out.write_int_le(meta.width)
  out.write_int_le(meta.height)
  for field in meta.layout.fields() {
    let scalar = match field.scalar {
      I8 => 0
      U8 => 1
      I16 => 2
      U16 => 3
      I32 => 4
      U32 => 5
      F32 => 6
      F64 => 7
    }
    let name = @utf8.encode(field.name)
    out.write_byte(name.length().to_byte())
    out.write_byte(scalar.to_byte())
    out.write_int_le(field.count)
    out.write_bytesview(name[:])
  }
  out.to_bytes()
}

///|
fn index_node_count(node : LodNode) -> Int32 {
  let mut result = 1
  for child in node.children {
    result += index_node_count(child)
  }
  result
}

///|
fn index_write_node(out : @buffer.Buffer, node : LodNode) -> Unit {
  out.write_byte(node.children.length().to_byte())
  if node.children.is_empty() {
    out.write_int_le(node.first.index)
    out.write_bytesview(node.first.bytes[:])
  } else {
    for child in node.children {
      index_write_node(out, child)
    }
  }
}

///|
fn index_write_block(out : @buffer.Buffer, block : IndexBlock) -> Unit {
  out.write_int_le(block.points)
  if block.box is Some(box) {
    out.write_int_le(1)
    let (x, y, z) = box.min
    let (u, v, w) = box.max
    out.write_double_le(x)
    out.write_double_le(y)
    out.write_double_le(z)
    out.write_double_le(u)
    out.write_double_le(v)
    out.write_double_le(w)
  } else {
    out.write_int_le(0)
    for _ in 0..<6 {
      out.write_int64_le(0L)
    }
  }
}

///|
fn index_modified_valid(modified : Int64) -> Bool {
  -9007199254740991L <= modified && modified <= 9007199254740991L
}

///|
/// Encode version 1 of the host-independent index body. The host supplies
/// both 32-byte identities and the exact source header through its final
/// newline. Any integrity footer and filesystem interaction belong to the host.
pub fn encode_spatial_index(
  file : BinaryFile,
  directory : IndexDirectory,
  tree : LodTree,
  header : BytesView,
  quick : BytesView,
  full : BytesView,
  modified : Int64,
  extra : BytesView,
) -> Bytes raise PcdError {
  let stride = file.meta.layout.stride
  guard header.length() == file.data_offset &&
    quick.length() == 32 &&
    full.length() == 32 &&
    index_modified_valid(modified) else {
    raise Invalid("空间索引源文件身份信息无效")
  }
  guard directory.next == file.meta.points &&
    directory.file.meta.width == file.meta.width &&
    directory.file.meta.height == file.meta.height &&
    directory.file.data_offset == file.data_offset &&
    directory.file.meta.layout.fields() == file.meta.layout.fields() &&
    tree.points == file.meta.points &&
    tree.layout.fields() == file.meta.layout.fields() else {
    raise Invalid("空间索引目录、样本树和原文件不一致")
  }
  guard extra.length() <= index_max_extra else {
    raise Limit("空间索引的宿主附加数据超过 20 MiB")
  }
  let schema = index_schema(file.meta)
  let blocks = directory.blocks.length()
  let nodes = index_node_count(tree.root)
  let size = index_fixed +
    header.length() +
    schema.length() +
    blocks * index_block_size +
    nodes +
    tree.samples * (4 + stride) +
    extra.length()
  guard size <= index_max_bytes else {
    raise Limit("空间索引超过 64 MiB")
  }
  let out = @buffer.Buffer(capacity=size)
  out.write_bytesview(index_magic[:])
  out.write_int_le(1)
  out.write_int_le(header.length())
  out.write_int_le(stride)
  out.write_int_le(file.meta.points)
  out.write_int64_le(index_file_size(file))
  out.write_int64_le(modified)
  out.write_int_le(blocks)
  out.write_int_le(tree.samples)
  out.write_int_le(nodes)
  out.write_int_le(tree.depth)
  out.write_int_le(extra.length())
  out.write_int_le(schema.length())
  out.write_bytesview(quick)
  out.write_bytesview(full)
  out.write_bytesview(header)
  out.write_bytesview(schema[:])
  for block in directory.blocks {
    index_write_block(out, block)
  }
  index_write_node(out, tree.root)
  out.write_bytesview(extra)
  out.to_bytes()
}

///|
fn index_long(bytes : BytesView, pos : Int32) -> Int64 {
  let low = word(bytes, pos).reinterpret_as_uint().to_int64()
  (word(bytes, pos + 4).to_int64() << 32) | low
}

///|
fn index_double(bytes : BytesView, pos : Int32) -> Double {
  index_long(bytes, pos).reinterpret_as_uint64().reinterpret_as_double()
}

///|
fn index_read_box(
  bytes : BytesView,
  p : Int32,
) -> SpatialBounds? raise PcdError {
  let box : SpatialBounds = {
    min: (
      index_double(bytes, p + 8),
      index_double(bytes, p + 16),
      index_double(bytes, p + 24),
    ),
    max: (
      index_double(bytes, p + 32),
      index_double(bytes, p + 40),
      index_double(bytes, p + 48),
    ),
  }
  match word(bytes, p + 4) {
    0 => {
      guard box.min == (0.0, 0.0, 0.0) && box.max == (0.0, 0.0, 0.0) else {
        raise Invalid("空空间块的保留字段无效")
      }
      None
    }
    1 => {
      guard box.valid_box() else { raise Invalid("空间块包围盒无效") }
      Some(box)
    }
    _ => raise Invalid("空间块包围盒标记无效")
  }
}

///|
priv struct IndexTreeReader {
  bytes : BytesView
  end : Int32
  directory : IndexDirectory
  reader : LodReader
  seen : Map[Int32, Bool]
  mut pos : Int32
  mut nodes_left : Int32
  mut samples_left : Int32
}

///|
fn IndexTreeReader::node(
  self : IndexTreeReader,
  depth : Int32,
) -> LodNode raise PcdError {
  guard self.nodes_left > 0 && self.pos < self.end else {
    raise Invalid("空间索引样本树被截断或节点数无效")
  }
  self.nodes_left -= 1
  let children = self.bytes[self.pos].to_int()
  self.pos += 1
  if children > 0 {
    guard depth > 0 && children >= 2 && children <= 8 else {
      raise Invalid("空间索引样本树深度或子节点数无效")
    }
    let branch = Array(capacity=children)
    for _ in 0..<children {
      branch.push(self.node(depth - 1))
    }
    return lod_branch(branch)
  }
  let layout = self.directory.file.meta.layout
  let pos = self.pos + 4
  let end = pos + layout.stride
  guard self.samples_left > 0 && end <= self.end else {
    raise Invalid("空间索引样本记录被截断或记录数无效")
  }
  self.samples_left -= 1
  let index = word(self.bytes, self.pos)
  guard index >= 0 &&
    index < self.directory.file.meta.points &&
    !self.seen.contains(index) else {
    raise Invalid("空间索引样本点号重复或越界")
  }
  self.seen[index] = true
  let { x, y, z, } = self.reader
  let position = (x(pos), y(pos), z(pos))
  guard self.directory.box_at(index) is Some(box) &&
    box.contains_point(position) else {
    raise Invalid("空间索引样本坐标不在所属块内")
  }
  validate_binary_values(layout, self.bytes[pos:end], 1, index)
  let bytes = lod_copy_bytes(
    self.bytes.data(),
    self.bytes.start_offset() + pos,
    layout.stride,
  )
  self.pos = end
  lod_leaf({ index, position, bytes, })
}

///|
/// Parse and structurally validate a version 1 index body. The source header,
/// layout, and size are checked against the supplied BinaryFile. The host
/// compares quick/full identity bytes with the selected file before reuse.
pub fn decode_spatial_index(
  file : BinaryFile,
  header : BytesView,
  bytes : BytesView,
) -> SpatialIndex raise PcdError {
  guard bytes.length() <= index_max_bytes else {
    raise Limit("空间索引超过 64 MiB")
  }
  guard bytes.length() >= index_fixed && bytes[0:8] == index_magic[:] else {
    raise Invalid("空间索引文件签名无效或头部被截断")
  }
  guard word(bytes, 8) == 1 else {
    raise Unsupported("不支持该空间索引版本")
  }
  let header_size = word(bytes, 12)
  let stride = file.meta.layout.stride
  let modified = index_long(bytes, 32)
  guard header_size == file.data_offset &&
    header_size == header.length() &&
    word(bytes, 16) == stride &&
    word(bytes, 20) == file.meta.points &&
    index_long(bytes, 24) == index_file_size(file) &&
    index_modified_valid(modified) else {
    raise Invalid("空间索引与源文件尺寸或布局不匹配")
  }
  let blocks = word(bytes, 40)
  let samples = word(bytes, 44)
  let nodes = word(bytes, 48)
  let depth = word(bytes, 52)
  let extra_size = word(bytes, 56)
  let schema = index_schema(file.meta)
  guard blocks > 0 &&
    blocks <= index_max_blocks &&
    blocks <= file.meta.points &&
    samples > 0 &&
    samples <= file.meta.points &&
    samples <= 262144 &&
    samples <= 33554432 / stride &&
    nodes >= samples &&
    nodes <= 2 * samples - 1 &&
    depth >= 0 &&
    depth <= 10 &&
    samples <= 1 << (depth * 3) &&
    extra_size >= 0 &&
    extra_size <= index_max_extra &&
    word(bytes, 60) == schema.length() else {
    raise Invalid("空间索引声明的区段或节点数量无效")
  }
  let header_end = index_fixed + header_size
  let schema_end = header_end + schema.length()
  let directory_end = schema_end + blocks * index_block_size
  let tree_end = directory_end + nodes + samples * (4 + stride)
  guard bytes.length() == tree_end + extra_size else {
    raise Invalid(
      "空间索引区段长度不符，文件可能截断或附带多余字节",
    )
  }
  guard bytes[index_fixed:header_end] == header &&
    bytes[header_end:schema_end] == schema[:] else {
    raise Invalid("空间索引与源文件头或字段布局不匹配")
  }
  let directory = index_directory(file)
  for i in 0..<blocks {
    let pos = schema_end + i * index_block_size
    let points = word(bytes, pos)
    directory.check_next(directory.next, points)
    directory.append(points, index_read_box(bytes, pos))
  }
  guard directory.bounds() is Some(_) else {
    raise Invalid("空间索引未完整覆盖原始点或缺少有限 XYZ")
  }
  let layout = file.meta.layout
  let input : IndexTreeReader = {
    bytes,
    directory,
    reader: lod_axes(layout).reader(bytes),
    end: tree_end,
    seen: Map([]),
    pos: directory_end,
    nodes_left: nodes,
    samples_left: samples,
  }
  let root = input.node(depth)
  guard input.pos == tree_end &&
    input.nodes_left == 0 &&
    input.samples_left == 0 else {
    raise Invalid("空间索引样本树与声明的节点或字节数不符")
  }
  {
    directory,
    tree: { samples, depth, root, layout, points: file.meta.points, },
    quick: bytes[64:96].to_owned(),
    full: bytes[96:128].to_owned(),
    modified,
    extra: bytes[tree_end:],
  }
}
