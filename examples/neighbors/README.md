# 用 MoonBit 查找原始点号附近的点

`diff-dir` 报告第 2 点的 `ring` 变化。假如想看它周围的点，点号相邻的第 1、3 点未必最近。这个独立的 Native 应用从文件读取第 2 点的 XYZ，按三维直线距离搜索整份点云，返回可直接用于复查的原始点号。

## 运行示例

在仓库或本地候选包解压目录的根目录运行。示例的 `moon.mod` 依赖 MoonPCD 0.2.0，`moon.work` 通过相对路径使用本地候选源码。运行只需 MoonBit Native，示例读取文件用的是标准库。单独复制示例时请一并配置本地工作区，[接入说明](../../README.mbt.md#add-to-a-moonbit-project)列出了布局。Mooncakes 上的 0.1.0 没有该示例所用的分段读取和跨块近邻接口。

```sh
moon -C examples/neighbors build . --target native --release
app=examples/neighbors/_build/native/release/build/example/neighbors/neighbors.exe
"$app" testdata/mixed_binary.pcd 2 2 4
```

参数顺序为 `文件 K 点号 [点号 ...]`。这里的 K 为 2，依次查询第 2、4 点。K 包含定位点，允许 1 到 8,192。一次最多查询 64 个点。每个查询输出一行 JSON。

```jsonl
{"point":2,"points":4,"center":[-1,2,3],"neighbors":[2,4],"blocks":1,"visited_blocks":1,"read_bytes":549}
{"point":4,"points":4,"center":[0.125,1,2],"neighbors":[2,4],"blocks":1,"visited_blocks":1,"read_bytes":190}
```

两行的 `neighbors` 都是 `[2,4]`。程序按距离选点，**按原点号升序输出**。包括输入在内，所有对外点号均从 1 开始。库内索引从 0 开始。坐标重合时先保留定位点，其余同距离点按较小点号取舍。XYZ 有 NaN 的记录不能参加搜索，若定位点本身坐标无效，则在标准错误中报告点号并停止。脚本调用时请检查退出码，后续查询出错时，已输出的行仍会保留。

## 如何用于自己的应用

[main.mbt](main.mbt) 只导入公开 API 和标准库。文件需为小端 `DATA binary`，包含单分量 `x`、`y`、`z`。字段顺序不限，允许整数、Float32 与 Float64 混用。搜索使用文件中存储的坐标，不应用 VIEWPOINT 变换。

1. `parse_stream_header` 解析前缀，`binary_file` 核对文件总长度。用 `range(anchor, 1)` 得到定位记录的字节偏移，按位置读取、校验，再通过 `get` 按名称取坐标。
2. 首次查询按点序读取，块大小最多 1 MiB，在整条记录的边界分块。每个块经 `validate` 校验后交给 `nearest_points` 创建的查询器。用 `add` 返回的包围盒记录每块的坐标范围。最多 131,072 个块，超出时返回错误。
3. 同一进程的后续查询先读定位点所在块，再用 `may_match` 排除不可能入选的块。边界等距时仍需读块。空间上相邻的点散布在文件各处时，仍可能遍历所有记录。
4. 从 `indexes()` 取得源索引。需要回查其他属性时，将索引传给 `range`，校验后按名取值即可。示例仅输出中心坐标和点号，不写入源文件。

`visited_blocks` 只计搜索阶段实际扫描的块数。`read_bytes` 是本次向文件接口请求的字节数，包含首次最多 65,537 字节的头部探测、单独读取的定位记录和搜索块。区域重叠会重复计数。该指标不反映系统缓存命中或物理磁盘读量。首次成功查询已检查全部记录，后续只校验重新读取的块。请使用写入已完成、查询期间不会变化的文件。程序核对文件大小和修改时间，无法保证得到并发写入时的一致快照。

## 复现与对照

```sh
python3 tools/check_neighbors.py --app "$app"
python3 tools/check_package.py
python3 tools/check_neighbors.py --app "$app" --large
```

第一条覆盖字段重排、非对齐 Float64、无符号整数、跨块等距、坐标无效和损坏输入。第二条还需要 Node.js，在临时目录解压本地候选包，将应用源码移到与核心库同级的独立模块重新构建和测试，不发布任何内容。

第三条需在系统临时目录预留超过 1 GiB 空间。脚本生成 1,024 行、每行 65,536 点的合成网格。按“中间、同一中间点、首点、尾点”的顺序取最近 9 点，分别启动四次进程和在一个进程内处理四次，再截短文件一个字节检查报错。脚本输出各次耗时和请求字节数。Linux 装有 GNU time 时还记录应用进程峰值 RSS。该样例各行间距大，适合检查能否跳过整块。

### 可选的 PCL 近邻对照

需要 PCL 1.14 开发环境、C++17 编译器和 [PCL 1.14.0 的 bun0 样例](https://github.com/PointCloudLibrary/pcl/blob/pcl-1.14.0/test/bun0.pcd)。在仓库根目录将已有的样例路径填入 `bun`。

```sh
bun=_build/bun0.pcd
mkdir -p _build
g++ -std=c++17 -O1 tools/pcl_neighbors.cpp $(pkg-config --cflags --libs pcl_io) -o _build/neighbor-pcl-ref
python3 tools/check_neighbors_pcl.py --app "$app" --pcl _build/neighbor-pcl-ref --bun "$bun"
```

脚本校验样例哈希，将 397 点的七列按 Float32 写入临时 binary 文件。PCL 八叉树和 MoonPCD 分别查询每个点，K 取 1、8、32、128。Python 用相同的存储坐标独立穷举，并核对选中的点号。另用 9 个合成点验证重合与等距，当第 K 个点与下一点完全等距，PCL 可能选择不同的原点号。程序分别统计点号一致和边界等距的情况，严格核对返回数量、每个距离值及 MoonPCD 的点号取舍。

## 一次本地复测

在 WSL2、MoonBit 0.1.20261207 Native release 和 PCL 1.14.0 上，`bun0` 的 1,588 次查询返回的点号集合全部相同。合成样例的 45 次查询中，39 次点号相同。其余 6 次只在等距边界上选了不同点号，按原坐标复算的距离序列一致。

1 GiB 网格测试连续运行三轮。每轮都按相同顺序查询四次，先运行四个独立进程，再让一个进程复用索引。计时包含进程启动，未清理系统文件缓存。

| 四次查询的执行方式 | 应用请求字节合计 | 三轮总耗时的中位数 | 单进程峰值 RSS 最大观测 |
| --- | ---: | ---: | ---: |
| 分别运行 | 4,295,229,508 | 9.267 秒 | 4,608 KiB |
| 同一进程复用索引 | 1,076,953,153 | 2.097 秒 | 4,864 KiB |

在这个网格中，首次扫描 1,024 个块，后三次各扫描 1 块。表中耗时与内存仅代表这个样例和测试环境，不能据此推算乱序点云的查询速度。
