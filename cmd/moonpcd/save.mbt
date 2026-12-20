///|
/// Exclusive creation prevents clobbering the source, links or existing files.
/// Never clean up a destination if the open itself failed.
async fn save_new(path : String, output : Bytes) -> Unit {
  let f = @fs.open(path, mode=WriteOnly, create_mode=CreateNew)
  errdefer @fs.remove(path, allow_missing=true)
  defer f.close()
  f.write(output[:])
  f.sync()
}
