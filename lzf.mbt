///|
/// Decode raw LZF blocks into an already bounded output size. Match copies
/// run forward because a reference may overlap the bytes being produced.
fn lzf_decode(input : BytesView, size : Int32) -> Bytes raise PcdError {
  let output = FixedArray::make(size, b'\x00')
  let mut read = 0
  let mut written = 0
  while read < input.length() {
    let token = read
    let control = input[read].to_int()
    read += 1
    if control < 32 {
      let length = control + 1
      guard length <= input.length() - read else {
        raise Invalid("LZF byte \{token}: truncated literal")
      }
      guard length <= size - written else {
        raise Invalid("LZF byte \{token}: literal exceeds declared output size")
      }
      output.blit_from_bytesview(written, input[read:read + length])
      read += length
      written += length
    } else {
      let length_code = control >> 5
      let mut length = length_code + 2
      if length_code == 7 {
        guard read < input.length() else {
          raise Invalid("LZF byte \{token}: missing extended match length")
        }
        length += input[read].to_int()
        read += 1
      }
      guard read < input.length() else {
        raise Invalid("LZF byte \{token}: missing match offset")
      }
      let distance = (((control & 31) << 8) | input[read].to_int()) + 1
      read += 1
      guard distance <= written else {
        raise Invalid("LZF byte \{token}: match precedes start of output")
      }
      guard length <= size - written else {
        raise Invalid("LZF byte \{token}: match exceeds declared output size")
      }
      for i in written..<(written + length) {
        output[i] = output[i - distance]
      }
      written += length
    }
  }
  guard written == size else {
    raise Invalid("LZF output size: expected \{size} bytes, got \{written}")
  }
  Bytes::from_array(output[:])
}

///|
fn write_lzf_literal(
  output : @buffer.Buffer,
  input : BytesView,
  start : Int32,
  end : Int32,
) -> Unit {
  if end > start {
    output.write_byte((end - start - 1).to_byte())
    output.write_bytesview(input[start:end])
  }
}

///|
/// Greedy LZF encoder. Remember a recent position for a three-byte prefix,
/// then compare actual bytes before emitting a reference. Literal spans
/// are emitted in blocks of at most 32 bytes.
fn lzf_encode(input : BytesView) -> Bytes {
  let positions = FixedArray::make(65536, -1)
  let output = @buffer.Buffer()
  let end = input.length()
  let mut pos = 0
  let mut literal = 0
  while pos < end {
    let mut length = 0
    let mut distance = 0
    if end - pos >= 3 {
      let prefix = (input[pos].to_int() << 16) |
        (input[pos + 1].to_int() << 8) |
        input[pos + 2].to_int()
      let hash = prefix.reinterpret_as_uint() * 0x9e3779b1U
      let index = (hash >> 16).reinterpret_as_int()
      let previous = positions[index]
      positions[index] = pos
      distance = pos - previous
      if previous >= 0 && distance <= 8192 {
        let limit = (end - pos).min(264)
        while length < limit && input[previous + length] == input[pos + length] {
          length += 1
        }
      }
    }
    if length >= 3 {
      write_lzf_literal(output, input, literal, pos)
      let offset = distance - 1
      let length_code = length - 2
      output.write_byte(((length_code.min(7) << 5) | (offset >> 8)).to_byte())
      if length_code >= 7 {
        output.write_byte((length_code - 7).to_byte())
      }
      output.write_byte(offset.to_byte())
      pos += length
      literal = pos
    } else {
      pos += 1
      if pos - literal == 32 {
        write_lzf_literal(output, input, literal, pos)
        literal = pos
      }
    }
  }
  write_lzf_literal(output, input, literal, end)
  output.to_bytes()
}
