///|
async fn open_input(path : String, follow_symlink~ : Bool = true) -> @fs.File {
  guard @fs.kind(path, follow_symlink~) == Regular else {
    fail("expected a regular file")
  }
  @fs.open(path, mode=ReadOnly)
}

///|
async fn read_whole(file : @fs.File, size : Int64) -> Bytes {
  guard size <= 134217728L else {
    raise @pcd.Limit("input exceeds 128 MiB for whole-cloud operations")
  }
  file.read_exactly(size.to_int())
}

///|
async fn read_input(path : String, follow_symlink~ : Bool = true) -> Bytes {
  let file = open_input(path, follow_symlink~)
  defer file.close()
  read_whole(file, file.size())
}

///|
async fn read_pcd_header(file : @fs.File, size : Int64) -> @pcd.Header {
  @pcd.parse_stream_header(file.at(0L).read_exactly(size.min(65537L).to_int()))
}

///|
fn start_binary(
  file : @fs.File,
  size : Int64,
  header : @pcd.Header,
) -> (@pcd.BinaryStream, @fs.FileView) raise @pcd.PcdError {
  let stream = @pcd.binary_stream(header)
  let offset = header.data_offset.to_int64()
  stream.check_size(size - offset)
  (stream, file.at(offset))
}

///|
async fn next_binary(
  stream : @pcd.BinaryStream,
  payload : @fs.FileView,
) -> @pcd.BinaryBlock? {
  let size = stream.next_size()
  if size == 0 {
    stream.finish(eof=payload.read() is None)
    None
  } else {
    Some(stream.consume(payload.read_exactly(size)[:]))
  }
}

///|
async fn drain_binary(
  stream : @pcd.BinaryStream,
  payload : @fs.FileView,
) -> Unit {
  while next_binary(stream, payload) is Some(_) {
    ()
  }
}

///|
async fn validate_input(path : String, follow_symlink~ : Bool = true) -> Unit {
  let file = open_input(path, follow_symlink~)
  defer file.close()
  let size = file.size()
  let header = read_pcd_header(file, size)
  validate_open_input(file, size, header)
}

///|
async fn validate_open_input(
  file : @fs.File,
  size : Int64,
  header : @pcd.Header,
) -> Unit {
  if header.encoding == Binary {
    let (stream, payload) = start_binary(file, size, header)
    drain_binary(stream, payload)
  } else {
    @pcd.validate(read_whole(file, size))
  }
}
