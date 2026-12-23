///|
/// A validated block of complete little-endian records. first_point is
/// zero-based in the entire cloud, while get() takes a block-local index.
pub struct BinaryBlock {
  first_point : Int32
  points : Int32
  priv layout : Layout
  priv data : BytesView
}

///|
pub fn BinaryBlock::records(self : BinaryBlock) -> BytesView {
  self.data
}

///|
/// Borrow this validated block as a one-row cloud with the default viewpoint.
/// Local point 0 corresponds to first_point in the source. The usual 64 MiB
/// limit applies. This does not copy or rescan the underlying records.
pub fn BinaryBlock::as_cloud(self : BinaryBlock) -> Cloud raise PcdError {
  { meta: metadata(self.layout, self.points, 1), data: self.data, }
}

///|
pub fn BinaryBlock::get(
  self : BinaryBlock,
  point : Int32,
  name : String,
  component~ : Int32 = 0,
) -> Value raise PcdError {
  record_value(self.data, self.layout, self.points, point, name, component)
}

///|
/// A binary payload reader independent of the I/O source. Read next_size()
/// bytes at a time starting at Header.data_offset and pass them to consume().
/// Drop blocks when finished with them to keep memory bounded.
pub struct BinaryStream {
  meta : Metadata
  payload_size : Int64
  priv capacity : Int32
  priv mut consumed : Int32
}

///|
/// block_bytes is an upper bound. Every block is aligned to whole records.
pub fn binary_stream(
  header : Header,
  block_bytes~ : Int32 = 1048576,
) -> BinaryStream raise PcdError {
  guard header.encoding == Binary else {
    raise Unsupported("streaming requires DATA binary")
  }
  let meta = header.meta
  guard block_bytes >= meta.layout.stride && block_bytes <= 1048576 else {
    raise Invalid("block_bytes must fit a record and be at most 1 MiB")
  }
  {
    meta,
    payload_size: meta.points.to_int64() * meta.layout.stride.to_int64(),
    capacity: block_bytes / meta.layout.stride,
    consumed: 0,
  }
}

///|
/// Check a known payload length, excluding the header.
pub fn BinaryStream::check_size(
  self : BinaryStream,
  bytes : Int64,
) -> Unit raise PcdError {
  validate_binary_size(self.payload_size, bytes)
}

///|
/// Return the next read size, or zero after consuming all declared points.
pub fn BinaryStream::next_size(self : BinaryStream) -> Int32 {
  self.capacity.min(self.meta.points - self.consumed) * self.meta.layout.stride
}

///|
/// Check one block and advance only on success. This returns a view of data.
pub fn BinaryStream::consume(
  self : BinaryStream,
  data : BytesView,
) -> BinaryBlock raise PcdError {
  let size = self.next_size()
  guard size > 0 && data.length() == size else {
    raise Invalid(
      "binary block at point \{self.consumed.to_int64()+1L}: expected \{size} bytes, got \{data.length()}",
    )
  }
  let layout = self.meta.layout
  let points = size / layout.stride
  let block = checked_binary_block(layout, data, self.consumed, points)
  self.consumed += points
  block
}

///|
fn checked_binary_block(
  layout : Layout,
  data : BytesView,
  first_point : Int32,
  points : Int32,
) -> BinaryBlock raise PcdError {
  validate_binary_values(layout, data, points, first_point)
  { first_point, points, layout, data, }
}

///|
/// After the final block, probe the source for EOF and pass the outcome here.
pub fn BinaryStream::finish(
  self : BinaryStream,
  eof~ : Bool,
) -> Unit raise PcdError {
  let bytes = self.consumed.to_int64() * self.meta.layout.stride.to_int64()
  self.check_size(bytes)
  guard eof else { raise Invalid("TrailingData: bytes after binary payload") }
}
