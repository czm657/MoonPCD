///|
/// The layout and absolute data offset of a binary file with a checked size.
/// Only the records passed to BinaryRange::validate are checked for values.
pub struct BinaryFile {
  meta : Metadata
  data_offset : Int32
}

///|
/// Check the total source size, including the header, before reading ranges.
pub fn binary_file(
  header : Header,
  file_size : Int64,
) -> BinaryFile raise PcdError {
  guard header.encoding == Binary else {
    raise Unsupported("random ranges require DATA binary")
  }
  let meta = header.meta
  let data_offset = header.data_offset
  let payload_size = meta.points.to_int64() * meta.layout.stride.to_int64()
  validate_binary_size(data_offset.to_int64() + payload_size, file_size)
  { meta, data_offset, }
}

///|
/// One non-empty range of complete records. The absolute byte interval is
/// [offset, offset + byte_count) and first_point is zero-based in the source.
pub struct BinaryRange {
  first_point : Int32
  points : Int32
  offset : Int64
  byte_count : Int64
  priv layout : Layout
}

///|
/// Describe a random-access read without allocating or touching the payload.
pub fn BinaryFile::range(
  self : BinaryFile,
  first_point : Int32,
  points : Int32,
) -> BinaryRange raise PcdError {
  let total = self.meta.points
  guard first_point >= 0 &&
    first_point < total &&
    points > 0 &&
    points <= total - first_point else {
    raise Invalid(
      "binary range with \{points} points at index \{first_point} is outside \{total} points",
    )
  }
  let layout = self.meta.layout
  let stride = layout.stride.to_int64()
  {
    first_point,
    points,
    offset: self.data_offset.to_int64() + first_point.to_int64() * stride,
    byte_count: points.to_int64() * stride,
    layout,
  }
}

///|
/// Check that the read returned exactly this range and validate its values.
/// A caller with ranges too large for a BytesView can split the read by point.
pub fn BinaryRange::validate(
  self : BinaryRange,
  data : BytesView,
) -> BinaryBlock raise PcdError {
  validate_binary_size(self.byte_count, data.length().to_int64()) catch {
    Invalid(reason) =>
      raise Invalid("binary range at point \{self.first_point+1}: \{reason}")
    error => raise error
  }
  checked_binary_block(self.layout, data, self.first_point, self.points)
}
