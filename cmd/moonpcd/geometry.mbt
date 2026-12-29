///|
priv struct GeometryInput {
  handle : @fs.File
  binary : @pcd.BinaryFile
  unpacked : Bytes?
  directory : @pcd.IndexDirectory
  index_bytes : Int64
  mut read_bytes : Int64
}

///|
fn geometry_batch_end(first : Int32, total : Int32, capacity : Int32) -> Int32 {
  first + capacity.min(total - first)
}

///|
test "geometry final batch advances exactly to the Int32 point limit" {
  let total = 2147483647
  for capacity in [131072, 4194304 / 12] {
    let last = (total - 1) / capacity * capacity
    assert_true(last < total)
    assert_true(total - last < capacity)
    assert_eq(geometry_batch_end(last - capacity, total, capacity), last)
    assert_eq(geometry_batch_end(last, total, capacity), total)
  }
}

///|
async fn GeometryInput::block(
  self : GeometryInput,
  range : @pcd.BinaryRange,
) -> @pcd.BinaryBlock {
  if self.unpacked is Some(bytes) {
    let start = range.offset.to_int()
    return range.validate(bytes[start:start + range.byte_count.to_int()])
  }
  let bytes = self.handle
    .at(range.offset)
    .read_exactly(range.byte_count.to_int())
  self.read_bytes += range.byte_count
  range.validate(bytes[:])
}

///|
async fn geometry_read_index(
  handle : @fs.File,
  binary : @pcd.BinaryFile,
  header : BytesView,
  capacity : Int32,
  path : String,
) -> (@pcd.IndexDirectory, Int64, Int64) {
  let file = open_input(path)
  defer file.close()
  let size = file.size()
  guard size > 32L && size <= 67108896L else {
    raise @pcd.Invalid("geometry: invalid index file size for \{path}")
  }
  let bytes = file.read_exactly(size.to_int())
  let end = bytes.length() - 32
  let body = bytes[:end]
  guard geometry_sha256(body)[:] == bytes[end:] else {
    raise @pcd.Invalid("geometry: index checksum mismatch for \{path}")
  }
  let index = @pcd.decode_spatial_index(binary, header, body)
  let hashes = @buffer.Buffer()
  hashes.write_bytesview(geometry_sha256(header)[:])
  let mut read_bytes = 0L
  let total = binary.meta.points
  for first = 0
      first < total
      first = geometry_batch_end(first, total, capacity) {
    let span = binary.range(
      first,
      geometry_batch_end(first, total, capacity) - first,
    )
    let rows = handle.at(span.offset).read_exactly(span.byte_count.to_int())
    read_bytes += span.byte_count
    hashes.write_bytesview(geometry_sha256(rows[:])[:])
  }
  guard geometry_sha256(hashes.to_bytes()[:]) == index.full else {
    raise @pcd.Invalid("geometry: full source identity mismatch for \{path}")
  }
  (index.directory, size, read_bytes)
}

///|
async fn geometry_input(handle : @fs.File, sidecar : String?) -> GeometryInput {
  let size = handle.size()
  let prefix = handle.at(0L).read_exactly(size.min(65537L).to_int())
  let header = @pcd.parse_stream_header(prefix)
  guard sidecar is None || header.encoding == Binary else {
    raise @pcd.Unsupported("geometry: a sidecar requires original DATA binary")
  }
  let unpacked = if header.encoding == Binary {
    None
  } else {
    let bytes = read_whole(handle, size)
    Some(@pcd.encode(@pcd.decode(bytes), Binary))
  }
  let binary = match unpacked {
    None => @pcd.binary_file(header, size)
    Some(bytes) =>
      @pcd.binary_file(
        @pcd.parse_stream_header(bytes),
        bytes.length().to_int64(),
      )
  }
  let capacity = 4194304 / binary.meta.layout.stride
  guard (binary.meta.points - 1) / capacity < 16384 else {
    raise @pcd.Limit("geometry: source exceeds 16384 blocks")
  }
  if sidecar is Some(path) {
    let (directory, index_bytes, verified_bytes) = geometry_read_index(
      handle,
      binary,
      prefix[:binary.data_offset],
      capacity,
      path,
    )
    return {
      handle,
      binary,
      unpacked,
      directory,
      index_bytes,
      read_bytes: prefix.length().to_int64() + verified_bytes,
    }
  }
  let directory = @pcd.index_directory(binary)
  let source : GeometryInput = {
    handle,
    binary,
    unpacked,
    directory,
    index_bytes: 0L,
    read_bytes: prefix.length().to_int64() +
    (if unpacked is Some(_) { size } else { 0L }),
  }
  let total = binary.meta.points
  for first = 0
      first < total
      first = geometry_batch_end(first, total, capacity) {
    let range = binary.range(
      first,
      geometry_batch_end(first, total, capacity) - first,
    )
    directory.add(source.block(range))
  }
  source
}

///|
priv struct GeometryOptions {
  threshold : Double
  unit : String
  details : Int32
  all : Bool
  before_index : String?
  after_index : String?
}

///|
fn geometry_options(
  args : ArrayView[String],
) -> GeometryOptions raise @pcd.PcdError {
  let mut threshold = None
  let mut unit = "coordinate units"
  let mut details = 20
  let mut all = false
  let mut has_details = false
  let mut before_index = None
  let mut after_index = None
  let mut i = 0
  while i < args.length() {
    match args[i:] {
      ["--threshold", token, ..] if threshold is None => {
        let value = @string.parse_double(token) catch { _ => -1.0 }
        guard value >= 0.0 && !value.is_inf() else {
          raise @pcd.Invalid(
            "geometry: threshold must be finite and nonnegative",
          )
        }
        threshold = Some(value)
        i += 2
      }
      ["--unit", label, ..] if !label.is_empty() && label.length() <= 80 => {
        unit = label
        i += 2
      }
      ["--details", text, ..] if !all => {
        details = @string.parse_int(text, radix=10) catch { _ => -1 }
        guard details >= 0 && details <= 10000 else {
          raise @pcd.Invalid("geometry: details must be in 0..10000")
        }
        has_details = true
        i += 2
      }
      ["--all", ..] if !has_details => {
        all = true
        i += 1
      }
      ["--before-index", path, ..] if before_index is None => {
        before_index = Some(path)
        i += 2
      }
      ["--after-index", path, ..] if after_index is None => {
        after_index = Some(path)
        i += 2
      }
      _ => raise @pcd.Invalid("geometry: invalid option '{args[i]}'")
    }
  }
  guard threshold is Some(value) else {
    raise @pcd.Invalid("geometry: --threshold is required")
  }
  { threshold: value, unit, details, all, before_index, after_index, }
}

///|
fn geometry_nullable(value : Double?) -> Json {
  match value {
    None => Json::null()
    Some(d) => Json::number(d)
  }
}

///|
fn geometry_emit(direction : String, row : @pcd.GeometryMatch) -> Unit {
  let neighbor = match row.neighbor {
    None => Json::null()
    Some(id) => Json::number((id + 1).to_double())
  }
  let result : Json = {
    "type": "match",
    "direction": direction,
    "source_point": Json::number((row.source_point + 1).to_double()),
    "neighbor_point": neighbor,
    "distance": geometry_nullable(row.distance),
    "above": Json::boolean(row.above),
    "valid_xyz": Json::boolean(row.valid),
    "distance_overflow": Json::boolean(row.overflow),
  }
  println(result.stringify())
}

///|
async fn geometry_direction(
  source : GeometryInput,
  target : GeometryInput,
  direction : String,
  options : GeometryOptions,
) -> Unit {
  let before = source.read_bytes + target.read_bytes
  let summary = @pcd.geometry_summary(options.threshold)
  let tree_cache : Map[Int32, @pcd.GeometryTarget] = Map([])
  let order = []
  let mut retained = 0
  let mut reads = 0
  let mut hits = 0
  let mut emitted = 0
  let binary = source.binary
  let count = binary.meta.points
  let capacity = @pcd.geometry_batch_rows.min(
    4194304 / binary.meta.layout.stride,
  )
  for first = 0
      first < count
      first = geometry_batch_end(first, count, capacity) {
    let block = source.block(
      binary.range(first, geometry_batch_end(first, count, capacity) - first),
    )
    let query = @pcd.geometry_query(block, target.directory)
    while query.next() is Some(range) {
      let key = range.first_point
      let tree = match tree_cache.get(key) {
        Some(tree) => {
          hits += 1
          tree
        }
        None => {
          while retained + range.points > 524288 || order.length() >= 32 {
            let old = order.remove(0)
            if tree_cache.get(old) is Some(tree) {
              retained -= tree.points
            }
            tree_cache.remove(old)
          }
          let tree = @pcd.geometry_target(target.block(range))
          reads += 1
          retained += range.points
          tree_cache[key] = tree
          order.push(key)
          tree
        }
      }
      query.add(tree)
    }
    query.finish(summary, row => {
      if options.all ||
        (
          emitted < options.details &&
          row.valid &&
          (row.above || row.neighbor is None)
        ) {
        geometry_emit(direction, row)
        emitted += 1
      }
    })
  }
  let result : Json = {
    "type": "direction",
    "direction": direction,
    "source_points": Json::number(summary.total.to_double()),
    "valid_xyz": Json::number(summary.valid.to_double()),
    "excluded_nan": Json::number((summary.total - summary.valid).to_double()),
    "target_points": Json::number(target.binary.meta.points.to_double()),
    "matched": Json::number((summary.valid - summary.absent).to_double()),
    "no_neighbor": Json::number(summary.absent.to_double()),
    "distance_overflow": Json::number(summary.overflow.to_double()),
    "threshold": Json::number(options.threshold),
    "unit": options.unit,
    "above": Json::number(summary.above.to_double()),
    "denominator": Json::number(summary.valid.to_double()),
    "above_ratio": geometry_nullable(
      if summary.valid == 0 {
        None
      } else {
        Some(summary.above.to_double() / summary.valid.to_double())
      },
    ),
    "max_finite_distance": geometry_nullable(summary.max_finite),
    "source_read_bytes": Json::number(
      (source.read_bytes + target.read_bytes - before).to_double(),
    ),
    "target_trees_built": Json::number(reads.to_double()),
    "target_tree_cache_hits": Json::number(hits.to_double()),
  }
  println(result.stringify())
}

///|
async fn run_geometry(
  before : String,
  after : String,
  args : ArrayView[String],
) -> Unit {
  let options = geometry_options(args)
  let a = open_input(before)
  defer a.close()
  let b = open_input(after)
  defer b.close()
  let left = geometry_input(a, options.before_index)
  let right = geometry_input(b, options.after_index)
  let indexed_bytes = left.read_bytes + right.read_bytes
  geometry_direction(left, right, "before_to_after", options)
  geometry_direction(right, left, "after_to_before", options)
  let result : Json = {
    "type": "summary",
    "threshold": Json::number(options.threshold),
    "unit": options.unit,
    "mode": "exact",
    "directory_read_bytes": Json::number(indexed_bytes.to_double()),
    "index_read_bytes": Json::number(
      (left.index_bytes + right.index_bytes).to_double(),
    ),
    "before_index_reused": Json::boolean(left.index_bytes > 0L),
    "after_index_reused": Json::boolean(right.index_bytes > 0L),
    "source_read_bytes": Json::number(
      (left.read_bytes + right.read_bytes).to_double(),
    ),
  }
  println(result.stringify())
}
