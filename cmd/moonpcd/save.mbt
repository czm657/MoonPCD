///|
/// Exclusive creation prevents clobbering the source, links or existing files.
/// Never clean up a destination if the open itself failed.
async fn save_new(
  path : String,
  cloud : @pcd.Cloud,
  mode : @pcd.Encoding,
) -> Unit {
  // Fail encoding before opening the destination. Binary records are already
  // packed in the required order and can be passed straight to the file.
  let output = match mode {
    Binary => cloud.binary_header()
    _ => @pcd.encode(cloud, mode)
  }
  let f = @fs.open(path, mode=WriteOnly, create_mode=CreateNew)
  errdefer @fs.remove(path, allow_missing=true)
  defer f.close()
  f.write(output[:])
  if mode == Binary {
    f.write(cloud.records())
  }
  f.sync()
}
