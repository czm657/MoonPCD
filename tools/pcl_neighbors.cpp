// Test-only reference for the small, finite float32 fixtures in
// check_neighbors_pcl.py. Instantiate PCL's octree from its own headers.
#define PCL_NO_PRECOMPILE
#include <pcl/io/pcd_io.h>
#include <pcl/octree/octree_search.h>
#include <pcl/pcl_config.h>

#include <algorithm>
#include <charconv>
#include <iostream>
#include <string_view>
#include <vector>

static unsigned positive(std::string_view text) {
  unsigned value = 0;
  const auto end = text.data() + text.size();
  const auto parsed = std::from_chars(text.data(), end, value);
  return parsed.ec == std::errc{} && parsed.ptr == end ? value : 0;
}

int main(int argc, char** argv) {
  if (argc == 2 && std::string_view(argv[1]) == "--version") {
    std::cout << PCL_VERSION_PRETTY << '\n';
    return 0;
  }
  if (argc < 4) return 1;
  const unsigned k = positive(argv[2]);
  if (k == 0 || k > 8192) return 1;
  auto cloud = pcl::make_shared<pcl::PointCloud<pcl::PointXYZ>>();
  if (pcl::io::loadPCDFile(argv[1], *cloud) != 0 || cloud->empty()) return 2;
  pcl::octree::OctreePointCloudSearch<pcl::PointXYZ> tree(0.005);
  tree.setInputCloud(cloud);
  tree.addPointsFromInputCloud();
  for (int arg = 3; arg < argc; ++arg) {
    const unsigned point = positive(argv[arg]);
    if (point == 0 || point > cloud->size()) return 1;
    pcl::Indices indices;
    std::vector<float> distances;
    const auto found = tree.nearestKSearch((*cloud)[point - 1], k, indices, distances);
    if (found != std::min<std::size_t>(k, cloud->size()) || indices.size() != found)
      return 3;
    // Emit PCL's actual choices, including its own handling of cutoff ties.
    std::cout << point;
    for (const auto index : indices) std::cout << ' ' << index + 1;
    std::cout << '\n';
  }
}
