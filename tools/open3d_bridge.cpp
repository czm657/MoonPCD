// Optional native Tensor API adapter for the binary PCD comparison.
#include <open3d/Open3DConfig.h>
#include <open3d/t/io/PointCloudIO.h>
#include <filesystem>
#include <iostream>
#include <string>

int main(int argc, char** argv) {
  if (argc == 2 && std::string(argv[1]) == "--version") {
    std::cout << OPEN3D_VERSION << '\n';
    return 0;
  }
  if (argc != 4 || std::string(argv[2]) != "binary" ||
      std::filesystem::exists(argv[3])) return 1;
  try {
    open3d::t::geometry::PointCloud cloud;
    if (!open3d::t::io::ReadPointCloud(argv[1], cloud)) return 2;
    return open3d::t::io::WritePointCloud(argv[3], cloud) ? 0 : 3;
  } catch (const std::exception& e) {
    std::cerr << e.what() << '\n';
    return 2;
  }
}
