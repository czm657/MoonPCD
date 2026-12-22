///|
fn parse_diff_limit(text : String) -> Int32 {
  let limit = @string.parse_int(text, radix=10) catch { _ => -1 }
  guard limit >= 0 else {
    eprintln("moonpcd diff: --limit must be a nonnegative integer")
    @env.exit(1)
  }
  limit
}

///|
fn value_label(value : @pcd.Value) -> String {
  match value {
    Signed(x) => x.to_string()
    Unsigned(x) => x.to_string()
    Single(x) => float_label(x.to_double())
    Real(x) => float_label(x)
  }
}

///|
fn field_label(field : @pcd.Field?) -> String {
  match field {
    Some(f) => "\{f.name} \{type_label(f.scalar)} count=\{f.count}"
    None => "<absent>"
  }
}

///|
fn difference_labels(difference : @pcd.Difference) -> (String, String, String) {
  match difference {
    Shape((w1, h1), (w2, h2)) =>
      ("WIDTH x HEIGHT", "\{w1}x\{h1}", "\{w2}x\{h2}")
    Viewpoint(i, x, y) => ("VIEWPOINT[\{i}]", float_label(x), float_label(y))
    FieldDeclaration(i, x, y) =>
      ("field \{i+1}", field_label(x), field_label(y))
    Component(p, f, c, x, y) => {
      let name = if f.count == 1 { f.name } else { "\{f.name}[\{c}]" }
      ("point \{p+1} \{name}", value_label(x), value_label(y))
    }
  }
}

///|
fn print_difference(difference : @pcd.Difference) -> Unit {
  let (location, expected, actual) = difference_labels(difference)
  println("\{location}: expected \{expected}, actual \{actual}")
}

///|
fn diff_options(
  options : ArrayView[String],
  allow_jsonl~ : Bool = false,
) -> (Bool, Int32, Bool) {
  for remaining = options, by_name = false, limit = None, jsonl = false {
    match remaining {
      [] => break (by_name, limit.unwrap_or(20), jsonl)
      ["--by-name", .. rest] if !by_name => continue rest, true, limit, jsonl
      ["--limit", text, .. rest] if limit is None =>
        continue rest, by_name, Some(parse_diff_limit(text)), jsonl
      ["--jsonl", .. rest] if allow_jsonl && !jsonl =>
        continue rest, by_name, limit, true
      _ => {
        eprintln(usage())
        @env.exit(1)
      }
    }
  }
}

///|
fn report_diff(
  points : Int32,
  count : Int64,
  details : ArrayView[@pcd.Difference],
  points_compared : Bool,
) -> Unit {
  if count == 0L {
    println("equal: \{points} points")
    return
  }
  for detail in details {
    print_difference(detail)
  }
  if !points_compared {
    println(
      "point values skipped: different point counts or field declarations",
    )
  }
  println("differences: \{count} (shown \{details.length()})")
  @env.exit(4)
}

///|
async fn run_diff(
  expected_path : String,
  actual_path : String,
  options : ArrayView[String],
) -> Unit {
  let (by_name, limit, _) = diff_options(options)
  let pair = compare_paths(
    Some(expected_path),
    Some(actual_path),
    limit,
    by_name,
    follow_symlink=true,
  )
  if pair.expected_error is Some(error) {
    exit_with_error(expected_path, error)
  }
  if pair.actual_error is Some(error) {
    exit_with_error(actual_path, error)
  }
  guard pair.comparison is Some(c) else {
    fail("binary comparison did not return a result")
  }
  report_diff(c.points, c.difference_count, c.details, c.points_compared)
}
