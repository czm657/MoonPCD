///|
// A separate Native application. Every file access stays on this side of
// the MoonPCD interface, including the one-record read for the center.
async fn read_block(
  file : @fs.File,
  range : @pcd.BinaryRange,
) -> @pcd.BinaryBlock {
  let bytes = file.at(range.offset).read_exactly(range.byte_count.to_int())
  range.validate(bytes[:])
}

///|
fn coordinate(
  row : @pcd.BinaryBlock,
  name : String,
) -> Double raise @pcd.PcdError {
  match row.get(0, name) {
    Signed(n) => n.to_double()
    Unsigned(n) => n.to_double()
    Single(n) => n.to_double()
    Real(n) => n
  }
}

///|
// Cache only the bounds of validated blocks, for this open file only.
// A missing entry after the first pass means no finite XYZ in that block.
priv struct Search {
  file : @fs.File
  size : Int64
  modified : @fs.Timestamp
  prefix_size : Int32
  source : @pcd.BinaryFile
  capacity : Int32
  bounds : Array[@pcd.SpatialBounds?]
  mut indexed : Bool
}

///|
async fn new_search(file : @fs.File) -> Search {
  let modified = file.mtime()
  let size = file.size()
  let prefix = file.at(0L).read_exactly(size.min(65537L).to_int())
  let source = @pcd.binary_file(@pcd.parse_stream_header(prefix), size)
  let capacity = 1048576 / source.meta.layout.stride
  let blocks = (source.meta.points - 1) / capacity + 1
  guard blocks <= 131072 else {
    raise @pcd.Limit("more than 131072 blocks, split the file first")
  }
  {
    file,
    size,
    modified,
    prefix_size: prefix.length(),
    source,
    capacity,
    bounds: Array::make(blocks, None),
    indexed: false,
  }
}

///|
async fn Search::find(self : Search, point : Int32, k : Int32) -> Json {
  let file = self.file
  let total = self.source.meta.points
  let anchor = point - 1
  let record = self.source.range(anchor, 1)
  let row = read_block(file, record)
  let x = coordinate(row, "x")
  let y = coordinate(row, "y")
  let z = coordinate(row, "z")
  let query = @pcd.nearest_points((x, y, z), anchor, k) catch {
    @pcd.Invalid(message) => raise @pcd.Invalid("point \{point}: \{message}")
    error => raise error
  }
  let prefix_bytes = if self.indexed { 0 } else { self.prefix_size }
  let mut read_bytes = prefix_bytes.to_int64() + record.byte_count
  let mut visited = 0
  let blocks = self.bounds.length()
  // Start a repeat query at its anchor. A tight cutoff often rules out
  // distant blocks. An exact tie still requires checking source indexes.
  let start = if self.indexed { anchor / self.capacity } else { 0 }
  for i in 0..<blocks {
    let index = (start + i) % blocks
    if self.indexed && i != 0 {
      guard self.bounds[index] is Some(box) && query.may_match(box) else {
        continue
      }
    }
    let first = index * self.capacity
    let range = self.source.range(first, self.capacity.min(total - first))
    let block = read_block(file, range)
    let box = query.add(block)
    if !self.indexed {
      self.bounds[index] = box
    }
    read_bytes += range.byte_count
    visited += 1
  }
  guard file.size() == self.size && file.mtime().equal(self.modified) else {
    fail("file changed during the search")
  }
  self.indexed = true
  let neighbors = query.indexes().map(id => id + 1)
  {
    "point": ToJson::to_json(point),
    "points": ToJson::to_json(total),
    "center": ToJson::to_json([x, y, z]),
    "neighbors": ToJson::to_json(neighbors),
    "blocks": ToJson::to_json(blocks),
    "visited_blocks": ToJson::to_json(visited),
    "read_bytes": Json::number(read_bytes.to_double()),
  }
}

///|
fn positive(
  text : String,
  name : String,
  maximum : Int32,
) -> Int32 raise @pcd.PcdError {
  let value = @string.parse_int(text, radix=10) catch { _ => 0 }
  guard value >= 1 && value <= maximum else {
    raise @pcd.Invalid("\{name} must be in 1..\{maximum}")
  }
  value
}

///|
async fn run(args : Array[String]) -> Unit {
  guard args is [_, path, count, .. positions] &&
    positions.length() >= 1 &&
    positions.length() <= 64 else {
    raise @pcd.Invalid(
      "usage: neighbors FILE K POINT [POINT ...] (up to 64 points)",
    )
  }
  let k = positive(count, "K", 8192)
  guard @fs.kind(path) == Regular else { fail("expected a regular file") }
  let file = @fs.open(path, mode=ReadOnly)
  defer file.close()
  let search = new_search(file)
  let points = positions.map(text => {
    positive(text, "POINT", search.source.meta.points)
  })
  for point in points {
    println(search.find(point, k).stringify())
  }
}

///|
async fn main {
  run(@env.args()) catch {
    @pcd.Invalid(message) | @pcd.Unsupported(message) | @pcd.Limit(message) => {
      eprintln("neighbors: \{message}")
      @env.exit(2)
    }
    error => {
      eprintln("neighbors: \{error}")
      @env.exit(1)
    }
  }
}
