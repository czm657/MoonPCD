// Optional test adapter only. Keep the runtime library independent of PCL.
#include <pcl/io/pcd_io.h>
#include <pcl/pcl_config.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>

int main(int argc, char** argv) {
  if (argc == 2 && std::string(argv[1]) == "--version") {
    std::cout << PCL_VERSION_PRETTY << '\n';
    return 0;
  }
  if (argc != 4 || std::filesystem::exists(argv[3])) return 1;
  pcl::PCLPointCloud2 cloud;
  Eigen::Vector4f origin;
  Eigen::Quaternionf rotation;
  int version;
  pcl::PCDReader reader;
  if (reader.read(argv[1], cloud, origin, rotation, version) != 0) return 2;
  pcl::PCDWriter writer;
  const std::string mode = argv[2];
  if (mode == "ascii") {
    // The default eight significant digits would merge adjacent timestamps.
    return writer.writeASCII(argv[3], cloud, origin, rotation, 17) == 0 ? 0 : 3;
  }
  if (mode != "binary" && mode != "binary_compressed") return 1;
  std::ofstream out(argv[3], std::ios::binary);
  if (!out) return 3;
  const int status = mode == "binary"
      ? writer.writeBinary(out, cloud, origin, rotation)
      : writer.writeBinaryCompressed(out, cloud, origin, rotation);
  if (status != 0) return 3;
  out.close();
  return out ? 0 : 3;
}
