///|
/// MoonLAS validates that the optional attributes are uniform within a file.
fn schema(source : @las.Document) -> @pcd.Layout raise @pcd.PcdError {
  guard source.points.length() > 0 else {
    raise @pcd.Unsupported("PCD export requires at least one LAS point")
  }
  let sample = source.points[0]
  let fields : Array[(String, @pcd.Scalar, Int32)] = [
    ("x", F64, 1),
    ("y", F64, 1),
    ("z", F64, 1),
    ("las_index", U32, 1),
    ("intensity", U16, 1),
    ("classification", U8, 1),
    ("return_number", U8, 1),
    ("number_of_returns", U8, 1),
    ("classification_flags", U8, 1),
    ("scanner_channel", U8, 1),
    ("scan_direction", U8, 1),
    ("edge_of_flight_line", U8, 1),
    ("scan_angle_raw", I16, 1),
    ("user_data", U8, 1),
    ("point_source_id", U16, 1),
  ]
  if sample.gps_time is Some(_) {
    fields.push(("gps_time", F64, 1))
  }
  if sample.rgb is Some(_) {
    fields.push(("red", U16, 1))
    fields.push(("green", U16, 1))
    fields.push(("blue", U16, 1))
  }
  if sample.nir is Some(_) {
    fields.push(("nir", U16, 1))
  }
  @pcd.layout(fields)
}

///|
fn project(
  source : @las.Document,
  i : Int32,
) -> Array[@pcd.Value] raise @pcd.PcdError {
  let p = source.points[i]
  let pos = source.header.transform.position(p) catch {
    _ => raise @pcd.Invalid("invalid coordinates at LAS index \{i}")
  }
  let row : Array[@pcd.Value] = [
    Real(pos.x),
    Real(pos.y),
    Real(pos.z),
    Unsigned(i.reinterpret_as_uint()),
    Unsigned(p.intensity.reinterpret_as_uint()),
    Unsigned(p.classification.reinterpret_as_uint()),
    Unsigned(p.return_number.reinterpret_as_uint()),
    Unsigned(p.returns.reinterpret_as_uint()),
    Unsigned(p.flags.reinterpret_as_uint()),
    Unsigned(p.scanner_channel.reinterpret_as_uint()),
    Unsigned(if p.scan_direction { 1U } else { 0U }),
    Unsigned(if p.edge { 1U } else { 0U }),
    Signed(p.scan_angle),
    Unsigned(p.user_data.reinterpret_as_uint()),
    Unsigned(p.source_id.reinterpret_as_uint()),
  ]
  if p.gps_time is Some(time) {
    row.push(Real(time))
  }
  if p.rgb is Some((r, g, b)) {
    row.push(Unsigned(r.reinterpret_as_uint()))
    row.push(Unsigned(g.reinterpret_as_uint()))
    row.push(Unsigned(b.reinterpret_as_uint()))
  }
  if p.nir is Some(nir) {
    row.push(Unsigned(nir.reinterpret_as_uint()))
  }
  row
}

///|
/// Export scaled coordinates and standard point attributes. Keep the original
/// LAS file for its projection, extra bytes and any waveform data.
pub fn export_cloud(source : @las.Document) -> @pcd.Cloud raise {
  source.validate()
  let meta = @pcd.metadata(schema(source), source.points.length(), 1)
  @pcd.from_row_fn(meta, i => project(source, i))
}

///|
fn same_value(a : @pcd.Value, b : @pcd.Value) -> Bool {
  match (a, b) {
    (Real(x), Real(y)) => x.reinterpret_as_uint64() == y.reinterpret_as_uint64()
    _ => a == b
  }
}

///|
/// Rebuild an ordered subset from the original LAS records. Check the full
/// exported projection first so a changed value is never silently discarded.
pub fn select_original(
  source : @las.Document,
  selected : @pcd.Cloud,
) -> @las.Document raise {
  source.validate()
  let fields = schema(source).fields()
  let actual = selected.meta.layout
  guard actual.fields().length() == fields.length() else {
    raise @pcd.Invalid("selection must keep every exported field")
  }
  for f in fields {
    guard actual.field(f.name) is Some(g) &&
      g.scalar == f.scalar &&
      g.count == 1 else {
      raise @pcd.Invalid("selection missing or incompatible field \{f.name}")
    }
  }
  let kept = []
  let mut previous = -1
  for point in 0..<selected.meta.points {
    guard selected.get(point, "las_index") is Unsigned(index) &&
      index < source.points.length().reinterpret_as_uint() else {
      raise @pcd.Invalid("point \{point+1}: las_index out of range")
    }
    let i = index.reinterpret_as_int()
    guard i > previous else {
      raise @pcd.Invalid(
        "point \{point+1}: las_index must be strictly increasing",
      )
    }
    let expected = project(source, i)
    for k, field in fields {
      guard same_value(expected[k], selected.get(point, field.name)) else {
        raise @pcd.Invalid(
          "point \{point+1} field \{field.name} differs from LAS index \{i}",
        )
      }
    }
    kept.push(source.points[i])
    previous = i
  }
  source.with_points(kept)
}
