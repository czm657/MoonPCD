# 已对齐点云的几何比较

两个方向独立求最近邻。对每条有效的源 XYZ，查找另一份点云的最近原始记录，计算三维欧氏距离，并保留双方原始点号。两份文件可以有不同点数、点序和字段布局。输入应处在同一坐标系和尺度。本命令不做配准、单位换算或遮挡判断。

现有 `diff` 和查看器的「比较 PCD」仍按点序比较字段。打乱顺序可能改变字段比较结果。几何比较以坐标搜索，重排同一批坐标时双向距离应为零。

## Native CLI

```sh
moonpcd geometry before.pcd after.pcd --threshold 0.15 --unit m --details 20
moonpcd geometry before.pcd after.pcd --threshold 0.15 --unit m --all
moonpcd geometry before.pcd after.pcd --threshold 0.15 --unit m \
  --before-index before.pcd.mpcidx --after-index after.pcd.mpcidx
```

标准输出为 JSONL。`--details N` 每个方向最多写 N 条越阈或无近邻的原始点号示例，默认 20。`--all` 写出两侧的每条记录，包括排除的 NaN 行。处理成功时，以 `direction` 行与最后的 `summary` 行汇总。点号从 1 开始。输入和索引由宿主以只读方式打开。索引出错时可去掉相应 `--before-index` 或 `--after-index`，让命令重建目录。

默认单位标签为 `coordinate units`。`--unit` 只影响标签。阈值判定是 `distance > threshold`，恰好等于阈值不计入超阈。`denominator` 是方向源侧有效 XYZ 数，`above_ratio` 是超过阈值占该分母的比例。排除 NaN 的点保留 `valid_xyz=false`。另一侧没有有限 XYZ 时，`neighbor_point` 和 `distance` 为 `null`，进入 `no_neighbor`，不会按距离计入超阈。距值超出 Double 表示范围时仍给出最近点号，标为 `distance_overflow`，距值为 `null`。零个有效源点时比例为 `null`。

## 普通离线查看器

打开 HTML 后点「几何比较」。选择两份 PCD，可分别附上[持久空间索引](persistent-index.zh-CN.md)。填写阈值和单位，点「开始比较」。可在计算中点击「取消计算」。索引不匹配或损坏时，页面返回具体原因，点「清除配套索引」后可直接重试。

结果用同一机位显示两幅图。绿至黄代表阈值以内的距离，橙色为超阈，浅色为另一侧无有效记录。图上每侧最多展示 24,000 条按点号抽取的**已计算**记录。汇总一直使用全部结果。候选下拉框列出每向前 96 条越阈或无近邻的示例。点击图上的点或候选，可以查看两侧点号、距离和原始字段。原坐标、字段精度和点号来自所选文件。

## 实现和边界

- MoonBit 的 `geometry_target` 为一个原始区间的全部有限点建 KD 树。`geometry_query` 接受一块源记录和另一侧的完整 `IndexDirectory`。它先按包围盒距离下界规划读取，再用逐点下界剪枝。距离计算使用 Double，等距取较小的目标原始点号，重复坐标有确定结果。极小或极大距离比较使用幂二缩放，避免平方下溢或溢出导致错误排序。
- `GeometryQuery::next` 给出原始字节区间。宿主负责读取、校验、构建目标树和调用 `add`。`finish` 只在候选处理完整后输出，统计使用 `GeometrySummary`。每个查询批和目标树最多 131,072 条记录，宿主缓存最多 524,288 条目标记录及 32 棵树。每个方向只保留当前批次、有限数量的目标树和展示结果。
- 配套索引复用完整空间块目录。Native 和浏览器都会核对索引完整性与源文件完整内容。完整核验要读取原件一遍，几何比较也仍需构建每个被访问块的 KD 树。使用配套索引可以省去重扫计算块包围盒的工作，耗时和读取量仍取决于核验、块分布和索引大小。
- binary PCD 分块读取。ASCII 和 binary_compressed 沿用既有整文件解码路径，输入上限 128 MiB、解码记录上限 64 MiB。配套索引适用于原始 binary。大文件的连续块空间跨度如果很大，剪枝会减弱，目标块可能在多个批次重读。没有近邻半径或超限截断模式。两份独立采集的点云中，局部遮挡和重采样也可能产生较大的距离。
