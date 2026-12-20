///|
fn print_stats(
  cloud : @pcd.Cloud,
  names : ArrayView[String],
) -> Unit raise @pcd.PcdError {
  let fields = if names.is_empty() {
    cloud.meta.layout.fields().to_owned()
  } else {
    let selected = []
    for name in names {
      guard cloud.meta.layout.field(name) is Some(field) else {
        raise @pcd.Invalid("unknown field: \{name}")
      }
      selected.push(field)
    }
    selected
  }
  for field in fields {
    for component, stats in cloud.field_stats(field.name) {
      let name = if field.count == 1 {
        field.name
      } else {
        "\{field.name}[\{component}]"
      }
      let (minimum, maximum) = match stats.bounds {
        Some((lo, hi)) => (float_label(lo), float_label(hi))
        None => ("n/a", "n/a")
      }
      println(
        "\{name} \{type_label(field.scalar)} finite=\{stats.finite_count} nan=\{stats.nan_count} min=\{minimum} max=\{maximum}",
      )
    }
  }
}
