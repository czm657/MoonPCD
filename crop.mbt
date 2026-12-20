///|
fn crop_axis(
  layout : Layout,
  name : String,
  lower : Double,
  upper : Double,
) -> Field raise PcdError {
  guard !lower.is_nan() && !upper.is_nan() && !lower.is_inf() && !upper.is_inf() else {
    raise Invalid("crop: \{name} bounds must be finite")
  }
  guard lower <= upper else {
    raise Invalid("crop: \{name} minimum \{lower} exceeds maximum \{upper}")
  }
  guard layout.field(name) is Some(field) else {
    raise Invalid("crop: missing coordinate field \{name}")
  }
  guard field.count == 1 else {
    raise Invalid("crop: coordinate field \{name} must have COUNT 1")
  }
  field
}

///|
/// Crop to an inclusive box in stored XYZ coordinates. Rows with a NaN
/// coordinate are skipped. Keep full records in order, including custom fields,
/// and preserve the viewpoint. The output has HEIGHT 1 and WIDTH equal to the
/// number of selected points. An empty result is unsupported.
pub fn Cloud::crop_box(
  self : Cloud,
  minimum : (Double, Double, Double),
  maximum : (Double, Double, Double),
) -> Cloud raise PcdError {
  let (xmin, ymin, zmin) = minimum
  let (xmax, ymax, zmax) = maximum
  let layout = self.meta.layout
  let x = crop_axis(layout, "x", xmin, xmax)
  let y = crop_axis(layout, "y", ymin, ymax)
  let z = crop_axis(layout, "z", zmin, zmax)
  let out = @buffer.Buffer()
  let mut width = 0
  for point in 0..<self.meta.points {
    let start = point * layout.stride
    let px = load_numeric(self.data, start + x.offset, x.scalar)
    let py = load_numeric(self.data, start + y.offset, y.scalar)
    let pz = load_numeric(self.data, start + z.offset, z.scalar)
    if xmin <= px &&
      px <= xmax &&
      ymin <= py &&
      py <= ymax &&
      zmin <= pz &&
      pz <= zmax {
      out.write_bytesview(self.data[start:start + layout.stride])
      width += 1
    }
  }
  guard width > 0 else { raise Unsupported("crop: no points inside the box") }
  let meta = { ..self.meta, width, height: 1, points: width, }
  { meta, data: out.to_bytes()[:], }
}
