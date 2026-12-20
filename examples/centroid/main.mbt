///|
/// Only project the components needed by the numerical calculation.
fn number(value : @pcd.Value) -> Double {
  match value {
    Signed(x) => x.to_double()
    Unsigned(x) => x.to_double()
    Single(x) => x.to_double()
    Real(x) => x
  }
}

///|
fn centroid(cloud : @pcd.Cloud) -> (Double, Double, Double) raise {
  let mut sx = 0.0
  let mut sy = 0.0
  let mut sz = 0.0
  let mut n = 0
  for i in 0..<cloud.meta.points {
    let x = number(cloud.get(i, "x"))
    let y = number(cloud.get(i, "y"))
    let z = number(cloud.get(i, "z"))
    if x.is_nan() || y.is_nan() || z.is_nan() {
      continue
    }
    sx += x
    sy += y
    sz += z
    n += 1
  }
  guard n > 0 else { fail("no finite XYZ triples") }
  (sx / n.to_double(), sy / n.to_double(), sz / n.to_double())
}

///|
fn custom_cloud() -> @pcd.Cloud raise {
  let schema = @pcd.layout([
    ("ring", U16, 1),
    ("time", F64, 1),
    ("vector", F32, 3),
  ])
  let meta = @pcd.metadata(schema, 1, 1)
  @pcd.from_rows(meta, [
    [
      Unsigned(7U),
      Real(1700000000.25),
      Single(4.0F),
      Single(5.0F),
      Single(6.0F),
    ],
  ])
}

///|
async fn main {
  let args = @env.args()
  let path = if args.length() > 1 {
    args[1]
  } else {
    "testdata/mixed_ascii.pcd"
  }
  let original = @pcd.decode(@fs.read_binary(path))
  let (x, y, z) = centroid(original)
  println("centroid = (\{x}, \{y}, \{z})")

  // Encode the original cloud, including attributes the calculation ignored.
  let bytes = @pcd.encode(original, Binary)
  let copy = @pcd.decode(bytes)
  assert_eq(original.records(), copy.records())
  println(
    "retained \{copy.meta.points} points with \{copy.meta.layout.fields().length()} fields",
  )
  let fresh = @pcd.decode(@pcd.encode(custom_cloud(), Ascii))
  assert_eq(fresh.get(0, "vector", component=2), Single(6.0F))
  assert_eq(fresh.get(0, "time"), Real(1700000000.25))
  println("custom cloud round trip OK")
}
