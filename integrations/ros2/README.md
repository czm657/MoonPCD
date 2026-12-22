# ROS 2 PointCloud2 双向接入

此目录是独立 MoonBit module。`from_pointcloud2(layout, data)` 将一条消息的点记录转换为 MoonPCD `Cloud`，`to_pointcloud2(cloud, is_dense=...)` 返回 ROS 字段声明和紧密排列的字节视图。调用这两项 API 只需 MoonBit 和 MoonPCD。

## 离线转换真实消息

在 Linux 或 WSL 从仓库根目录运行。以下示例以 ROS 2 Humble 的 `sensor_msgs/msg/PointCloud2` CDR 为输入或输出，每个文件是一条序列化消息。

```sh
moon -C integrations/ros2 build --target native
python3 -m venv _build/ros2-venv
_build/ros2-venv/bin/python -m pip install rosbags==0.11.1
_build/ros2-venv/bin/python integrations/ros2/check_rosbags.py
```

测试用 rosbags 创建和读取 CDR，并用独立构造的紧密记录核对字节。它覆盖 2×2 有组织点云、全部八种标量类型、跨分量的字节序转换、未对齐偏移、点内与行尾填充、NaN 载荷、负零及损坏输入。

如果手头已有一条原始 CDR，可以运行下列命令。`metadata` 将时间、坐标系和密度标记写到 JSON，供导回时复用。

```sh
py=_build/ros2-venv/bin/python
tool=integrations/ros2/ros_cdr.py
"$py" "$tool" metadata frame.cdr > frame.ros.json
"$py" "$tool" to-pcd frame.cdr _build/frame.pcd
"$py" "$tool" from-pcd _build/frame.pcd _build/frame-back.cdr --metadata frame.ros.json
```

也可从任意 MoonPCD 支持的 PCD 编码导出 CDR。省略 `--metadata` 时，时间为零，`frame_id` 为空，`is_dense` 为 `false`。若修改了点云，应重新确认 sidecar 中的密度标记。转换命令要求输出路径不存在。

## 数据保留与边界

| 内容 | 转换行为 |
| --- | --- |
| 字段、点记录 | 保留 PCD 可表达的字段名、类型、分量、声明顺序、宽高及行优先点序。支持 ROS 类型代码 1–8 |
| 步长、偏移及字节序 | 导入遵循 `point_step`、`row_step` 和 `offset`。导出统一为紧密小端。填充及原始偏移不写入 PCD，别名字段分别打包 |
| 浮点 | Binary 保留 NaN 载荷、次正规值和符号零。沿用 MoonPCD 的 Infinity 拒绝策略。转为 ASCII 时只保留 NaN 的位置 |
| 时间、坐标系、密度 | 由可选 JSON sidecar 保留。PCD 文件只保存点云与 PCD 元数据 |
| PCD `VIEWPOINT` | ROS 点云消息没有对应位姿，导入取 PCD 默认值，导回 ROS 时应按应用需要另存 TF 或视点 |
| 限制 | 拒绝空点云、额外的 INT64/UINT64/BOOL 类型、PCD 不可表达的字段名、`_` 字段及 `rgb/rgba` 的浮点打包形式。内存点记录上限 64 MiB，离线 CDR 输入上限 128 MiB |

`pc2pcd` 是处理布局和二进制点记录的 Native 命令。`ros_cdr.py` 用 rosbags 处理 CDR 序列化。两者都可离线运行，暂未提供 rosbag 文件读写、ROS 节点、话题订阅或 TF 查询。

消息定义参见 [Humble PointCloud2](https://github.com/ros2/common_interfaces/blob/humble/sensor_msgs/msg/PointCloud2.msg) 和 [PointField](https://github.com/ros2/common_interfaces/blob/humble/sensor_msgs/msg/PointField.msg)。CDR 由 [rosbags 类型系统](https://ternaris.gitlab.io/rosbags/topics/typesys.html) 提供。
