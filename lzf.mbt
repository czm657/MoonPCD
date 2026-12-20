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
