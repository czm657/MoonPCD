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
fn print_difference(difference : @pcd.Difference) -> Unit {
  let (location, expected, actual) = match difference {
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
  println("\{location}: expected \{expected}, actual \{actual}")
}

///|
async fn read_diff_input(path : String) -> @pcd.Cloud {
  @pcd.decode(read_input(path, false)) catch {
    err => exit_with_error(path, err)
  }
}

///|
async fn run_diff(
  expected_path : String,
  actual_path : String,
  options : ArrayView[String],
) -> Unit {
  let (by_name, limit) = match options {
    [] => (false, 20)
    ["--by-name"] => (true, 20)
    ["--limit", limit] => (false, parse_diff_limit(limit))
    ["--by-name", "--limit", limit] | ["--limit", limit, "--by-name"] =>
      (true, parse_diff_limit(limit))
    _ => {
      eprintln(usage())
      @env.exit(1)
    }
  }
  let expected = read_diff_input(expected_path)
  let actual = read_diff_input(actual_path)
  let result = expected.compare(actual, max_details=limit, by_name~)
  if result.difference_count == 0 {
    println("equal: \{expected.meta.points} points")
    return
  }
  for detail in result.details {
    print_difference(detail)
  }
  if !result.points_compared {
    println(
      "point values skipped: different point counts or field declarations",
    )
  }
  println(
    "differences: \{result.difference_count} (shown \{result.details.length()})",
  )
  @env.exit(4)
}
