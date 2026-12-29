# MoonPCD 中文快速上手

MoonPCD 读写 PCD 0.7 的 ASCII、binary 和 binary_compressed。核心库使用纯
MoonBit，命令行和库都可以在 Linux x86-64 Native 上使用。Windows 用户可在 WSL2
Ubuntu 中构建和运行。

## 版本与使用方式

这份手册对应本地候选版 **0.2.0**。[Mooncakes](https://mooncakes.io/docs/czm657/moonpcd)
已发布的 0.1.0 可用于基础读写和比较。试用分段取点、全量框选、滤波和空间索引时，请使用候选版。

- **命令行**可从仓库或解压后的候选 ZIP 运行，下面的示例使用随包提供的合成点云。
- **作为 MoonBit 依赖**。将库包解压到 `moonpcd/`，在同级目录创建 `app/` 和 `moon.work`，按 [API 文档](../README.mbt.md#add-to-a-moonbit-project)添加导入。示例中的 `example/consumer` 是调用方，依赖版本为 `czm657/moonpcd@0.2.0`。本地工作区直接使用解压后的代码。
- **看三维点云**。完整源码含 `integrations/viewer`，库包不含查看器。从完整源码根目录运行 `python3 integrations/viewer/build.py`，双击 `_build/moonpcd-viewer.html`。加 `--pages` 可另建静态演示，默认显示合成道路上的变化点和前后值。[在线演示](https://czm657.github.io/MoonPCD/)仍是较早的版本。

## 构建与自检

安装 [MoonBit 工具链](https://www.moonbitlang.com/download)，然后在仓库根目录运行。
仓库的 CI 使用固定的 moonc v1.0.0-rc2+ca74ebe6d。可用
`bash tools/install-ci-moonbit.sh /tmp/moonpcd-toolchain` 安装同一套工具链，再把
该目录设为 `MOON_HOME` 并把其 `bin` 加入 `PATH`。

```sh
moon version --all
moon check --target native
moon build --target native
moon test --target native
python3 tools/check_cli.py
python3 tools/check_package.py
```

`check_package.py` 需要 Python 3、MoonBit 和 Node.js。它会重新生成本地库包，
解压后按 API 文档创建独立应用，在 Native 和 JS 后端运行三组测试。第一组核对读写和字段重排。
[滤波示例](../README.mbt.md#point-filters)保留相邻的三个点并核对完整记录。
[空间索引示例](../README.mbt.md#spatial-levels-of-detail)跨两个数据块取回原始索引 1、3，
即界面里的第 2、4 点。脚本还测试命令行、质心、近邻和按 ID 验收转存的应用，
并用已知差异验证跨库读写的校验程序。常规自检无需安装 PCL 或 Open3D。
另见[三套原生工具的读写实测与复现命令](readwrite-comparison.zh-CN.md)。

若解压目录位于另一个仓库忽略的 `_build/` 内，打包可能得到空 ZIP。
已有可信的 `check_source.py` 完整源码快照时，可在仓库根目录运行以下命令。
将 `path/to/source.zip` 换成实际路径，勿传入库包或未经核查的代码。

```sh
python3 tools/check_package.py --source-zip path/to/source.zip \
  --save-package _build/czm657-moonpcd-0.2.0.zip
```

脚本在系统临时目录构建并验证。可选的 `--save-package` 在通过后保留库包，
需指定已有目录中的新文件路径。命令不上传任何文件。

## 导出后点序变了，属性还对吗

`examples/record_audit` 是单独的 MoonBit 模块。它以两份文件共有的唯一 ID 为依据，
先恢复记录的对应关系，再按字段名比较。只改变点序和列序时会报告移动点数。
如果点在图像中的行列位置也有意义，应继续用普通 `moonpcd diff` 检查原始顺序。

在完整源码或库包根目录执行。`--demo` 会创建一个新目录，重复运行请换目录名。

```sh
moon -C examples/record_audit build . --target native --release
python3 tools/check_record_audit.py
demo=_build/audit-demo
python3 tools/check_record_audit.py --demo "$demo"
app=examples/record_audit/_build/native/release/build/example/record_audit/record_audit.exe
"$app" id "$demo/source.pcd" "$demo/reordered.pcd"
"$app" id "$demo/source.pcd" "$demo/damaged.pcd"
```

第一份结果应有 `moved=4`、`differences=0`，退出码 0。第二份故意损坏了 ID
`4294967295` 的两个属性，退出码 4。它从第 2 点移到了第 4 点，双精度 `time` 变化了一个
最小浮点间隔，`feature[1]` 从 4 变成 9。输出为 JSON，点号从 1 开始，分量下标从 0 开始。
`differences` 统计全部差异，`details` 最多显示 20 条。宽高、视点、字段类型和分量数也会核对。
若 `points_compared=false`，字段声明不兼容，尚未比较逐点值。

ID 字段必须在每份文件内唯一、两边类型相同，且每点只有一个 U8、U16 或 U32 值。
缺失、重复、陌生 ID 或点数不同都会拒绝匹配，退出码 2。参数和文件访问错误返回 1。
数值比较区分正负零，同类型的两个 NaN 视为相等。应用整文件读取，每份上限 100 万点、
128 MiB 文件和 64 MiB 解码后记录，额外空间随点数增长。没有稳定 ID 时不要用坐标猜测点的对应关系。

## 雷达点云处理

先用 `info` 确认实际字段名、类型、分量和点数，再用 `check` 验证完整输入。
以下命令使用仓库自带的合成样例。处理自己的帧时，把 `source` 换成本地文件。
实际雷达字段名由上游定义，例如径向速度可能叫 `v_r_compensated`，坐标和速度的单位
也应沿用上游约定。

```sh
pcd=_build/native/debug/build/cmd/moonpcd/moonpcd.exe
source=testdata/mixed_binary.pcd
"$pcd" info "$source"
"$pcd" check "$source"
"$pcd" stats "$source" x y z ring time
"$pcd" convert "$source" _build/frame-compressed.pcd --to binary_compressed
"$pcd" diff "$source" _build/frame-compressed.pcd
```

`stats` 可以看到坐标范围、有限值数量和 NaN 数量。`diff` 核对转存前后的尺寸、
视点、字段声明和逐点值，退出码 0 表示相等，4 表示有差异。用 `--limit 0` 只打印
总数。输出文件须使用新路径。

`convert`、`select` 和 `crop` 输出普通 binary 时会依次写入文件头和已有点记录。
库调用方也可依次写 `cloud.binary_header()` 与 `cloud.records()`，保留原宽高、视点和完整记录。
需要单个字节数组时仍可使用 `encode(cloud, Binary)`。这项优化保留了整云解码与原有大小限制。

```sh
"$pcd" diff testdata/mixed_binary.pcd testdata/changed.pcd --limit 1
```

这组文件只在第二点的 `ring` 上不同，输出 `point 2 ring: expected 7, actual 6`。比较按文件中原有点序进行，转换和字段提取会保留点序，无空间重配对。

如果上游软件改变了声明顺序，使用 `diff --by-name` 按原字段名对齐后再比较。
同名字段仍需匹配类型和分量数，缺列、多列和不匹配的声明都会列为差异。

如果只关心空间中的一块区域，先按原坐标裁剪，再导出下游需要的字段。
下面的裁剪框按 `XMIN YMIN ZMIN XMAX YMAX ZMAX` 排列，裁剪包含边界上的点。
输出保留选中点的原始顺序及属性，组织维度变为单行。

```sh
"$pcd" crop _build/frame-compressed.pcd _build/region.pcd --box -1 1 2 0.125 2 3
"$pcd" select _build/region.pcd _build/radar-fields.pcd x y z ring time
```

## 目录批量校验

以下命令把两份合成样例放入带子目录的目录树，然后按相对路径检查。

```sh
pcd=_build/native/debug/build/cmd/moonpcd/moonpcd.exe
sample=$(mktemp -d)
mkdir "$sample/nested"
cp testdata/mixed_ascii.pcd "$sample/first.pcd"
cp testdata/mixed_binary.pcd "$sample/nested/second.PCD"
"$pcd" check-dir "$sample"
"$pcd" check-dir "$sample" --jsonl
```

默认输出失败条目和总计。`--jsonl` 在 stdout 按相对路径排序输出每个候选文件
和扫描错误，最后一行是 `type="summary"`，含统计和 `exit_code`。
文件的 `status` 为 `ok`、`invalid`、`unsupported` 或 `read_error`。
读不到目录时，该目录返回 `type="directory"` 和 `status="scan_error"`，
根目录用 `.` 表示，其他可访问目录继续检查。JSON 会转义文件名中的换行等字符。

扩展名大小写均可，隐藏文件也会检查。扫描不会沿根目录内的符号链接进入子目录，
以 `.pcd` 结尾的符号链接或特殊文件会记录读取错误。目录名和 PCD 文件名须为
有效 UTF-8 且不含替代字符 U+FFFD，否则记录扫描错误。每次读一帧，按单文件的
三种编码规则校验。请在采集或转存写入结束后执行批量校验。

| 退出码 | 目录校验结果 |
| --- | --- |
| 0 | 有匹配文件且全部通过 |
| 1 | 使用错误、目录扫描或读取失败、无匹配文件（`no_matches`） |
| 2 | PCD 内容无效 |
| 3 | 格式不支持或超过资源上限 |

同时出现多类失败时，读取或扫描失败优先，其次是不支持或超限，最后是数据无效。
逐条结果保留各自的状态。

## 目录批量比对

下面把上一节的两帧转存为压缩格式，保留相对路径，再校验并比对两批文件。

```sh
converted=$(mktemp -d)
mkdir "$converted/nested"
"$pcd" convert "$sample/first.pcd" "$converted/first.pcd" --to binary_compressed
"$pcd" convert "$sample/nested/second.PCD" "$converted/nested/second.PCD" --to binary_compressed
"$pcd" check-dir "$converted"
"$pcd" diff-dir "$sample" "$converted" --jsonl
```

预期有 2 个 `equal`，退出码为 0。两批相对路径区分大小写，默认严格比较
字段声明和点值。上游会重排字段时可加 `--by-name`，同名字段仍需匹配类型和分量数。
每对文件默认最多输出 20 条差异，用 `--limit N` 修改，设为 0 时仍统计全部差异。

`missing` 表示目标目录缺帧，`extra` 表示目标目录多帧。未配对帧也会校验，
读取或数据问题会加在对应侧的 `expected_error` 或 `actual_error` 里。已配对但
有一侧无法解码时为 `error`。目录扫描失败的记录标为 `scan_error`，如果某帧在
失败目录中是否存在还无法确认，该帧标为 `unverified`。汇总的 `input_errors`
和 `scan_errors` 分别统计两侧的输入和扫描错误数。

`different` 表示成功解码的两帧有差异。`--jsonl` 中，已完成比较的记录有
`difference_count`、`points_compared` 和 `details`。点号从 1 开始，
字段分量从 0 开始，差异值用字符串保留 NaN、负零及整数的显示格式。
默认文本只列出异常的相对路径、差异和汇总。

退出码沿用目录校验的 0–3。只有缺帧、多帧或内容不同，且没有输入或扫描错误时，
返回 4。两边均没有候选文件时返回 1，一边为空而另一边有有效帧时返回 4。
批量比对在内存中保留路径清单，每次处理一对文件。两侧都是 binary 时逐块比对，
缺帧或多帧时也逐块校验已找到的 binary 帧。混合编码的配对沿用整云上限。
两批目录应在写入结束后检查。

### 复现千帧回归

在仓库根目录构建后运行 `python3 tools/check_batch.py`。脚本独立生成两批各
1,000 帧的合成 PCD，每帧 128 点，分布在两层嵌套目录中。两批轮换三种编码，
其中 10 帧在第二批调换字段顺序。随后把一个帧改名、截断一个压缩帧，并修改
重排帧中的一个点值。脚本会断言汇总、异常路径、差异值和退出码。GitHub
Actions 在每次 Native CI 中运行同一检查。

本机运行记录来自 WSL2 Ubuntu 24.04、MoonBit v1.0.0-rc2+ca74ebe6d
和 Native debug 构建。下表为单次运行，耗时包含读取 CLI 的 JSONL。

| 检查 | 实测结果 | 退出码 | 秒 |
| --- | --- | ---: | ---: |
| 校验源目录 | 1,000 通过 | 0 | 0.462 |
| 校验转存目录 | 1,000 通过 | 0 | 0.442 |
| 严格比对 | 990 相等，10 帧字段顺序不同 | 4 | 0.894 |
| 按名比对 | 1,000 相等 | 0 | 0.876 |
| 注入异常后校验 | 999 通过，1 截断 | 2 | 0.458 |
| 注入异常后严格比对 | 988 相等，10 不同，1 缺失，1 多出，1 截断 | 2 | 0.864 |
| 注入异常后按名比对 | 997 相等，1 改值，1 缺失，1 多出，1 截断 | 2 | 0.921 |

按名比对定位到 `route_00/segment_00/frame_0007.pcd` 第 65 点的
`ring` 从 71 变为 72，共 1 处点值差异。上述用时对应合成小帧。

## 处理大文件

对未压缩的小端 `DATA binary`，`info` 可读取大文件的头部，
`check`、`check-dir` 和 `stats` 每次读取最多 1 MiB 的完整点记录。
两侧都是 binary 时，`diff` 和 `diff-dir` 也逐块比较，支持默认严格模式和 `--by-name`。
点值差异和无穷值错误使用从 1 开始的全局点号。NaN 比较位置，统计时单独计数。
大文件比对每对最多保留 10,000 条差异明细，`--limit 0` 仍统计所有差异。

拿到报告里的原始点号后，可用[独立 MoonBit 近邻示例](../examples/neighbors/README.md)查找空间上最接近的记录。下例分别以第 2、4 点为中心，各取两个点（含中心点）。首次查询分块扫描整份文件，后续查询复用各块的坐标范围。

```sh
moon -C examples/neighbors build . --target native --release
app=examples/neighbors/_build/native/release/build/example/neighbors/neighbors.exe
"$app" testdata/mixed_binary.pcd 2 2 4
```

若要测量校验、统计和双文件比较的性能，可运行以下命令。

```sh
moon build --target native --release
python3 tools/benchmark_stream.py --mib 100 1024
```

脚本在系统临时目录生成合成文件，需要约 2 GiB 可用空间，退出时清理。可用
`--mib 1` 快速试跑。[数据规格、峰值 RSS 与错误定位记录](stream-benchmark.zh-CN.md)

请在文件写入完成后运行。流式 binary 点数最多为 2,147,483,647，文件长度
以 64 位整数计算。ASCII、binary_compressed、混合编码比对、
`convert`、`select` 和 `crop` 保留整云上限。

## 支持范围

- 支持低位在前的紧密排列记录、8/16/32 位整数、Float32、Float64 以及多分量字段。
  压缩格式按 PCD 规定先按字段重排，再使用 LZF。
- 压缩和普通 binary 保留 NaN 位模式，ASCII 保留 NaN 位置。有限浮点值保留精度和负零。
- 文件头上限 64 KiB。整云 API 的点记录上限 64 MiB，文件输入和输出上限 128 MiB。
  空点云、显式填充、64 位整数、旧版 Float32 打包颜色和无穷值会
  返回错误。
- GitHub Actions 检查格式、Native 构建、单元测试和 CLI 黑盒。
  [PCL 互读](../README.md#independent-pcl-validation)是可选本地验收。
- 浏览器查看器要求单分量 `x/y/z`。快速预览最多显示 30,000 点，数据区超过 64 MiB 的小端 binary 可分段读取。按报告跳转只检查读取到的记录，完整比较请用 CLI。打开单个文件后可选择 **随视图加载空间细节**，在建好索引后放大查看原始记录。
- **框选全部原始点** 按框选时的相机与视口计算，会包含被遮挡的点。确认操作前可核对预览与全量命中数。体素降采样限 100 万输入点，半径与统计滤波限 20 万输入点，三者均受整云大小限制。大文件可直接按字段范围分块筛选。

## 互操作验证范围

| 接入 | 已验证的流程 |
| --- | --- |
| [PCL 1.14.0](../README.md#independent-pcl-validation) | 三种 PCD 编码双向互读，4 组合成 schema 和公开 bun0，共 30 项。1–3 条记录的 PCL 压缩写入边界另有记录 |
| [ROS 2 Humble](https://github.com/czm657/MoonPCD/tree/main/integrations/ros2) | rosbags 离线 CDR 往返，覆盖 8 种标量、大小端、行填充和有组织点云。实时话题和 TF 尚未接入 |
| [LAS](https://github.com/czm657/MoonPCD/tree/main/integrations/moonlas) | MoonLAS 与 laspy 核对 LAS 点格式 0–10，示例从 PCD 裁剪结果选回原始 LAS 点记录 |

压缩布局和 LZF 字节格式分别参考
[PCL 的 PCD 0.7 文档](https://pointclouds.org/documentation/tutorials/pcd_file_format.html)
与 [LZF 格式说明](https://docs.racket-lang.org/lzf/index.html)。读写实现独立编写。
测试数据来源见[合成样例说明](../testdata/README.md)，
性能数据见[三编码基准](benchmark.md)。
