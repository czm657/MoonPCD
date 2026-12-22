///|
priv struct DiffInput {
  file : @fs.File
  size : Int64
  header : @pcd.Header
}

///|
priv struct DiffReport {
  points : Int32
  difference_count : Int64
  details : ArrayView[@pcd.Difference]
  points_compared : Bool
}

///|
priv struct DiffPair {
  comparison : DiffReport?
  expected_error : Error?
  actual_error : Error?
}

///|
async fn open_diff_side(path : String?, follow_symlink : Bool) -> DiffInput? {
  guard path is Some(path) else { return None }
  let file = open_input(path, follow_symlink~)
  errdefer file.close()
  let size = file.size()
  let header = read_pcd_header(file, size)
  Some({ file, size, header, })
}

///|
fn close_diff_side(side : Result[DiffInput?, Error]) -> Unit {
  if side is Ok(Some(input)) {
    input.file.close()
  }
}

///|
async fn validate_diff_side(side : Result[DiffInput?, Error]) -> Error? {
  match side {
    Err(error) => Some(error)
    Ok(None) => None
    Ok(Some(input)) =>
      try {
        validate_open_input(input.file, input.size, input.header)
        None
      } catch {
        error => Some(error)
      }
  }
}

///|
priv struct BinaryDiffSide {
  mut source : (@pcd.BinaryStream, @fs.FileView)?
  mut error : Error?
}

///|
fn prepare_binary_side(input : DiffInput) -> BinaryDiffSide {
  {
    source: Some(start_binary(input.file, input.size, input.header)),
    error: None,
  } catch {
    error => { source: None, error: Some(error), }
  }
}

///|
async fn BinaryDiffSide::next(self : BinaryDiffSide) -> @pcd.BinaryBlock? {
  guard self.source is Some((stream, payload)) else { return None }
  let block = next_binary(stream, payload) catch {
    error => {
      self.error = Some(error)
      None
    }
  }
  if block is None {
    self.source = None
  }
  block
}

///|
async fn BinaryDiffSide::drain(self : BinaryDiffSide) -> Unit {
  while self.next() is Some(_) {
    ()
  }
}

///|
async fn compare_binary_inputs(
  expected : DiffInput,
  actual : DiffInput,
  limit : Int32,
  by_name : Bool,
) -> DiffPair {
  let left = prepare_binary_side(expected)
  let right = prepare_binary_side(actual)
  let a = expected.header.meta
  let b = actual.header.meta
  let state = @pcd.binary_comparison(a, b, max_details=limit, by_name~)
  if state.points_compared && left.source is Some(_) && right.source is Some(_) {
    while left.next() is Some(a_block) && right.next() is Some(b_block) {
      state.add(a_block, b_block)
    }
  }
  // Drain the other side even if its partner fails or the schema cannot align.
  left.drain()
  right.drain()
  let comparison = if left.error is None && right.error is None {
    let result = state.finish()
    Some({
      points: a.points,
      difference_count: result.difference_count,
      details: result.details,
      points_compared: result.points_compared,
    })
  } else {
    None
  }
  { comparison, expected_error: left.error, actual_error: right.error, }
}

///|
fn above_whole_cloud_limit(input : DiffInput) -> Bool {
  let meta = input.header.meta
  meta.points > 67108864 / meta.layout.stride || input.size > 134217728L
}

///|
async fn decode_diff_side(input : DiffInput) -> @pcd.Cloud {
  // Use the already parsed header to avoid allocating oversized binary inputs.
  guard !above_whole_cloud_limit(input) else {
    raise @pcd.Limit("input exceeds whole-cloud limits for this comparison")
  }
  @pcd.decode(read_whole(input.file, input.size))
}

///|
async fn compare_inputs(
  expected : DiffInput,
  actual : DiffInput,
  limit : Int32,
  by_name : Bool,
) -> DiffPair {
  if expected.header.encoding == Binary && actual.header.encoding == Binary {
    if limit <= 10000 {
      return compare_binary_inputs(expected, actual, limit, by_name)
    }
    let a_large = above_whole_cloud_limit(expected)
    let b_large = above_whole_cloud_limit(actual)
    if a_large || b_large {
      let limit_error = @pcd.Limit(
        "large binary diff supports --limit up to 10000",
      )
      let a = validate_diff_side(Ok(Some(expected)))
      let b = validate_diff_side(Ok(Some(actual)))
      return {
        comparison: None,
        expected_error: if a_large && a is None {
          Some(limit_error)
        } else {
          a
        },
        actual_error: if b_large && b is None {
          Some(limit_error)
        } else {
          b
        },
      }
    }
  }
  let a = Ok(decode_diff_side(expected)) catch { error => Err(error) }
  let b = Ok(decode_diff_side(actual)) catch { error => Err(error) }
  let comparison = match (a, b) {
    (Ok(left), Ok(right)) => {
      let result = left.compare(right, max_details=limit, by_name~)
      Some({
        points: left.meta.points,
        difference_count: result.difference_count.to_int64(),
        details: result.details,
        points_compared: result.points_compared,
      })
    }
    _ => None
  }
  {
    comparison,
    expected_error: if a is Err(error) {
      Some(error)
    } else {
      None
    },
    actual_error: if b is Err(error) {
      Some(error)
    } else {
      None
    },
  }
}

///|
async fn compare_paths(
  expected_path : String?,
  actual_path : String?,
  limit : Int32,
  by_name : Bool,
  follow_symlink~ : Bool,
) -> DiffPair {
  let expected = Ok(open_diff_side(expected_path, follow_symlink)) catch {
    error => Err(error)
  }
  defer close_diff_side(expected)
  let actual = Ok(open_diff_side(actual_path, follow_symlink)) catch {
    error => Err(error)
  }
  defer close_diff_side(actual)
  match (expected, actual) {
    (Ok(Some(a)), Ok(Some(b))) => compare_inputs(a, b, limit, by_name)
    _ =>
      {
        comparison: None,
        expected_error: validate_diff_side(expected),
        actual_error: validate_diff_side(actual),
      }
  }
}
