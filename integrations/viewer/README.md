# MoonPCD 点云查看器

在仓库根目录运行一条命令。需要 MoonBit 和 Python 3，Windows 可在 WSL 中构建。

```sh
python3 integrations/viewer/build.py
```

用浏览器打开生成的 `_build/moonpcd-viewer.html`。它是独立 HTML，可复制到另一台机器离线打开。初始场景包含 4,972 个合成道路回波。**设备近景**载入 17,637 点的合成泵组，包含圆筒、凸缘、细栏杆和彼此遮挡的部件。

## 在空目录复现查看器与差异报告

在 Git 工程根目录执行。需要 Python 3.10+、MoonBit Native 和 JS 工具链、C 编译器及 Node。命令读取本地工作树中的实际内容，生成完整源码 ZIP，打印 SHA-256，再解压到全新的 `src` 下构建。该 ZIP 包含集成工程。Mooncakes 库包的验证另用 `python3 tools/check_package.py`。

```sh
python3 -B integrations/viewer/test_source.py
python3 -B integrations/viewer/check_source.py _build/review
```

默认每份合成点云的数据区为 1 MiB。要覆盖磁盘大文件，给第二条命令加 `--mib 1024`，预留至少 3 GiB。目标目录必须尚不存在。脚本拒绝遗漏新增文件。如有未跟踪的源码，请先用 `git ls-files --others --exclude-standard` 逐项核查，将确认可打包的新增源码路径逐行写入仓库外的 UTF-8 文件，再加 `--extra-list /path/to/reviewed.txt`。清单必须与未跟踪且未忽略的路径完全相符。不要列入本地数据、密钥或构建目录。制作前也应检查已跟踪文件的本地改动。

脚本检查 JS 测试、构建离线版和 Pages 预览、生成压缩样例，用原生 CLI 严格比较两份合成地形，核对报告中首、中、尾三个点的点号及强度前后值。浏览器回归另运行以下命令。预先安装 Chrome 和 playwright-core 1.57.0，`NODE_PATH` 指向其所在的 node_modules 绝对路径。

```sh
cd _build/review/src
export CHROME_BIN="$(command -v google-chrome)"
export VIEWER_COMPRESSED="$PWD/_build/viewer-check-compressed.pcd"
export VIEWER_REPORT_DIR="$PWD/_build/report-demo"
for test in browser large edit full_edit lod lod_disk lod_edges report spatial pages; do
  node "integrations/viewer/check_$test.cjs" || exit 1
done
LOD_MIB=128 node integrations/viewer/check_lod.cjs
node integrations/viewer/spark/check_surface.mjs
```

也可直接打开 `src/_build/moonpcd-viewer.html`，在比较界面选取同目录 `report-demo` 下的 `before/terrain.pcd`、`after/terrain.pcd` 和 `diff.jsonl`。概览与跳转只读局部记录。报告来自两份文件的完整比较，全文件近邻首次查询会扫描转换后的整份点云。

## 本机预览 Pages 候选

```sh
python3 integrations/viewer/build.py --pages
python3 -m http.server 8765 --bind 127.0.0.1 --directory _build/pages-preview
```

浏览器访问 `http://127.0.0.1:8765/MoonPCD/`。也可双击 `_build/pages-preview/MoonPCD/index.html`。演示默认载入 430 点道路差异，并显示一个可见变化点的原始字段及前后值。选取自己的文件时仍由同一页面本地处理。

`_build/pages-preview/MoonPCD/` 是部署根目录，其内容应作为一个整体交给静态站点构建。HTML 内含解码器和示例点云，页面底部可查看 MoonPCD 和 MoonBit 标准库许可。构建还提供单独的许可文件。仓库使用[手动部署工作流](../../.github/workflows/pages.yml)发布到 [GitHub Pages](https://czm657.github.io/MoonPCD/)。

- **打开 PCD** 支持 ASCII、binary 和 binary_compressed。解码由 MoonPCD 的 JavaScript 构建在 Web Worker 中完成。选择的文件只在浏览器内处理。
- **拖动**旋转，**滚轮**缩放。画布获得焦点时也可用方向键和 `+` / `-`。
- **着色字段**可选 `intensity`、`velocity` 等任意数值字段或单个分量。范围取可见预览记录中的有限值，跨零的速度使用以零为中心的对称范围。
- **点击**查看原文件点号及字段值，保留整数、浮点和多分量显示。开启**框选**再拖动矩形可高亮该屏幕区域内的预览点。

## 空间细节 LOD

单文件打开后，勾选画布下方的**随视图加载空间细节**。后台分两轮处理数据，
先确定范围，再生成保留原始记录的八叉树。扫描和索引以最多 4 MiB 的
整记录块推进。ASCII 和 LZF 文件先用原解析器转换，沿用 64 MiB 解码负载上限。
取消勾选可以中止扫描或返回快速预览。切换文件、按点号重新定位、撤销或应用编辑都会
关闭本次索引，之后可以重新勾选。同名文件各自建立索引。

快速概览按每个文件最多 8 个并发请求读取采样区间，先完成的读取不必等同批的其他区间。
浏览器按原始点序放回数据。快速预览或小文件解码成功后，可复用同一解码线程，
空闲 30 秒后释放。切换文件时仍会取消未完成的读取。高清预览、双文件比较和
解码失败时不保留该线程。计算表面朝向时，同一网格中的点共用邻域搜索结果。
空间索引阶段会在处理当前记录块时提前读取下一块。两轮扫描都逐块校验，
建树时缓存最近访问的体素编号，层级改变时清空缓存。

旋转或缩放后按可见范围和投影尺寸细化。视图从索引取回最多 65,000 条原始记录，
负载上限 8 MiB。相机变化时优先绘制上一视图的原始记录，待稳定后更新细节。选择点
期间保持当前记录集合。细节点沿用原始编号和完整字段，保留深度遮挡与拾取。屏幕局部
密度、深度不连续和视距共同约束点径。启用空间细节时采用深度点或 Canvas 原始点。

当点数超过单次视图上限时，可使用**近景补载原始点**。放大到 2 倍及以上、视图还有
空位时，查看器保留全部索引点，按原点序从视口内补取记录。关闭即可退回同视角的索引样本。
拖动旋转后松开鼠标，查看器立即请求当前视角的细节。若上一次补读还没结束，先取消旧请求，
等已发出的读取返回后再处理最后停留的视角。连续滚动缩放时会合并请求。
选点期间暂停更新。全量扫描期间到达的补载结果会丢弃。扫描完成或取消后，
若没有选中的点，查看器会自动按当前视角重试，无需再次拖动。

勾选大文件近景补载且索引有分散记录时，拖动会根据最近两帧的转角，预估约 32 毫秒后
的朝向。后台只从已校验的内存记录中选择过渡帧，按当前相机实际位置绘制。滚轮缩放时，
后台先计算可见点和读取区间。候选充足时先显示 12,000 至 18,000 个原始点。
单次滚轮或慢速滚动时，停下约 110 毫秒再读盘。连续快速滚动时，根据最近三个间隔
将等待时间调整为 68 至 110 毫秒。每次输入重新计时，预备阶段只用内存中的点。
最终视图按停下时的相机重新核对，过期结果不参与选点。
按下鼠标后，移动距离超过 4 个 CSS 像素才开始旋转，避免手指轻微抖动时重复绘制整个静态场景。
移动时保留深度测试，直接绘制到画布，暂缓全屏明暗和表面增强。点选、框选前会先以
当前记录和相机重绘完整的点号缓冲。松手后，后台为新视角计算增强点径，传回每点
17 字节的显示参数。这个临时开销与原始记录分开计算。只切换覆盖效果时无需重新读盘。

放大至少 2 倍且视图达到 3 万点时，查看器可将画面分成 2 至 4 个水平区域，
并行计算表面点径。每个区域额外读取上下各 16 个像素内的投影点，保留原点序和
全画布坐标，避免边界缺点。辅助线程只接收投影坐标，不读取文件。线程数按逻辑核心数
及画布面积限制。低配置或超大画布采用单线程计算。视角变化时可取消旧计算，
辅助线程启动失败或 3 秒内没有完成时退回索引线程计算。

- 总数不超过 1,048,576 点且解码后数据区不超过 16 MiB 时，默认勾选。第一轮扫描
  缓存已校验的记录，第二轮直接从内存建树，变换视角时也从内存补取。
- 超过任一限制时，仅原始小端 binary 文件提供此选项，默认关闭。手动勾选后，每次
  视角稳定时最多从原文件补读 64 个区间、同时读 4 段，合计不超过 16 MiB。
  同批相邻区间合并读取。建索引时
  顺带记录每段的少量 XYZ 提示，提示总量最多 3 MiB。查看器结合这些提示和索引点，
  优先补读落在不同稀疏区域的区间，并留出约四分之一的区间名额探查文件其他位置。
  候选点超过视图余量时，先按隔行交错的顺序填空的 2 × 2 像素格，再给已有点的格子
  补点。读下一组区间时同步投影上一组记录。状态栏显示本次补读量。快速转动时
  会取消过期请求，读取失败则退回索引视图。未读区间仍可能有可见点，不能用视图点数
  统计区域总点数。
- 空间索引的 32 MiB 原始记录预算如有余量，第二轮扫描还按分段抖动的点号保留至多
  12 MiB 完整原始记录。该部分与当前视角的补读记录共同参与取样，用于减少按连续
  文件区间补读时漏掉的扫描条带。每 256 条分散记录共用一个包围盒，整个包围盒在
  视口外时可跳过这组点的逐点投影。状态栏把分散记录字节与本次补读字节分别显示。

在 WebGL 深度点模式下，**增强表面覆盖**依邻点分布及深度调节点径，最大增至 11 个
CSS 像素。放大到 2 倍后，深度相近且有多方向支撑的点可以填补窄小的显示空隙。
遇到密集扫描线和稀疏区域交界时，按同一深度层的邻点重新估计间距，减少局部方块状缺口。
近景中，树枝等前景可能遮住 8 × 8 像素格内的部分背景。粗网格无法确认表面、
周围 24 × 24 像素内有至少 24 个点时，查看器会再检查 2 × 2 像素格。
只有同层邻点从八个方向包围该点时，这一步才允许扩大点径，直径上限为 6 个 CSS 像素。
当不同深度的点投到同一像素，前景边缘有同层邻点从多个方向支撑时，查看器会尽量保留
前景点的核心，减少后层颜色从边缘透出。核心的恢复直径以原点径和最近同层邻点间距
的一半中较小者为限。孤立点和部分稀疏边缘的单像素点投到像素角落时，深度渲染器会
将小圆点对齐到拾取所用的像素中心，避免漏画。此操作不改变源坐标和点号。
支持浮点颜色附件时，重叠区域还按距离、深度和颜色差混合。关闭该选项即可在相同点集上
核对原色。补色不会创建新点或写入点号缓冲，拾取和导出仍依据原始记录。
稀疏枝叶和深度断层附近仍可能有空隙。检查细小裂缝时，建议关掉增强再核对原始点。

**局部表面重建**默认关闭。在深度点模式下开启空间细节和增强表面覆盖，勾选此项，
放大到 2 倍及以上并停止操作。查看器从残留的小缺口向八个方向寻找可见邻点，
按点号取回点的投影中心。最近的中心不能超过 3 个 CSS 像素。至少需要三个不共线
的投影中心，并通过方向、颜色和深度检查，才能用局部平面估算深度、按距离估算颜色。
首次启用需要额外的投影坐标数组和纹理，各 512 KiB。估算只用于本次
显示，估算结果不能作为下一次拟合的依据。它不生成新的点号，不写入 PCD，也不改变
拾取和框选依据。拖动、过渡帧和全景不启用。大面积未扫描区域仍可能为空白。
检查真实缺口时，可在同一相机位置开关此项进行比较。

**局部三角网格**也默认关闭。在上述深度点模式下勾选此项，放大至少 2 倍并停稳，
可以单独查看网格效果，也可同时开启局部表面重建来处理网格外的小缺口。
查看器先显示原有点云，再由后台线程对本视图最多 65,000 个原始点建立
Delaunay 三角网。网格只引用原有顶点，不触发额外补读。转动、缩放或换文件会
丢弃过期网格，改变着色字段则复用连接关系。

构网先在相机投影中找邻点，再回到三维空间检查坡度和邻面是否连续。
长边还要检查周围的采样间距和缺口范围。WebGL 以独立深度缓冲绘制三角形，
在同层区域插值颜色，遇到明显色差和深度跳变时保留原有点的显示。
这是一张依赖视角的估计表面。遮挡处可能出现错误连接，缺少扫描的区域仍可能留空。
核对原始缺测时请关闭两个估计选项。三角形不参与拾取、框选或导出。

运行 `node integrations/viewer/check_mesh.cjs` 检查合成斜面、局部删块、贯穿缝和断层。
构建查看器后运行 `node integrations/viewer/check_mesh_browser.cjs`，
在离线 Chrome 中检查切换、过期任务、拾取和关闭网格后的画面。

索引常驻当前查看器的后台任务。最多保留 262,144 个代表点及 32 MiB 原始记录字节，
另有树节点和运行时开销。达到预算时逐级合并体素，每格保留原序第一条记录。
镜头放大可优先显示范围内的细粒度样本，更细的结构仍受索引分辨率和原始采样约束。
关闭近景补载时，建好索引后相机交互无需重读源文件。全量框选、滤波和导出仍使用原始数据。

运行 `node integrations/viewer/check_lod.cjs`，默认用 68 MiB 乱序合成点云在同一
查看器内对比增强开关，检查原始数据中未采样的条带。设置 `LOD_MIB=128` 可覆盖完整网格，
设置 `LOD_MIB=1024` 可重做 1 GiB 对照。用旧版查看器作基准时，
设置 `LOD_BASELINE` 和 `LOD_VIEWER` 指向两份 HTML。若旧版已有空间细节，另设
`LOD_COMPARE_DETAIL=1`。测试以相同投影和 800 × 520 像素实测深度渲染，核对原始
点号、字节、覆盖、外溢及交互耗时。可设置 `LOD_PUBLIC` 和 `LOD_WALL` 分别指定
299,090 点圣诞蕨和 474,444 点 Waldeck 彩色 PCD。实扫样例无完整轮廓真值，只记录
视口有效点和覆盖像素。

已有上版查看器时，可同时设置 `LOD_BASELINE`、`LOD_VIEWER`、`LOD_PUBLIC`、
`LOD_WALL`，执行 `node integrations/viewer/check_lod_render.cjs`。此对照关闭近景补载，
核对两版在相同索引样本下的覆盖、颜色和拾取。日常回归使用合成点云检查近景补载的
字节、点号、缓存上限和开关恢复，运行时不依赖实扫文件。

运行 `node integrations/viewer/check_lod_disk.cjs` 可在离线浏览器中核对大文件近景的
实际读取范围、逐点字节和点序，检查稀疏区域优先、切换文件、全量扫描结束后自动重试、
松手后补载、连续滚动、取消操作及短读后的恢复。

另运行 `node integrations/viewer/check_lod_edges.cjs` 检查双层遮挡、孤立点、
自由边界及 6 和 12 像素宽的狭缝。另用 3840 × 2160 的投影范围检查 65,000 点的
表面支撑网格，要求网格索引、遮挡标记和坐标数组合计低于 10 MiB。此限额不含渲染缓冲、
其他临时数组或点云本身。此测试的旧版基准需要支持空间细节。
两个测试都可用 `LOD_REPORT` 指向已建立的输出目录，保存渲染图和原始记录。

## 批量删点和加点

打开一份点云，编辑栏在画布下方。比较两份文件时只读。可直接在**合成道路**上练习。

1. 打开**框选**，拖出矩形。按住 Shift 补选，按住 Alt 减选，或使用下拉菜单。关闭框选后可旋转视角继续选。**反选**针对当前能绘制的预览点，Esc 清空选择。框选按屏幕投影计算，包含后方被遮挡的点。
2. 确认已选数量后点**删除选中**，或按 Delete。需要把选区单独导出时点**只留选中**。两者都保留入选记录的原有相对顺序，删点后从 1 重新编号。禁止生成空点云。Ctrl+Z 撤销，Ctrl+Shift+Z 或 Ctrl+Y 重做，最多保留十步。
3. **追加 PCD** 一次可选最多 16 份文件。输入文件总大小和解码后的新增记录总大小分别限 128 MiB。程序先读各文件头估算整批大小，超限请分批追加。单份解码后最多 64 MiB，普通整文件模式的合并结果也受 64 MiB 限制。上述数字只限制数据量，浏览器处理时还需要临时内存。文件按选择器返回的顺序追加，字段顺序可以不同，名称、类型、分量数须一致。一份出错就撤回整批。请先统一坐标系、单位和时间基准。工具不自动配准、去重或推测缺失属性。
4. **粘贴点**按对话框里的列序填写，每行一个点。支持空格、制表符或逗号分隔，多分量字段展开。合成道路样例可粘贴下面两行，分别表示 x、y、z、强度、速度和轨迹编号。

```text
2.0 2.0 0.0 0.8 -7 4
2.5 2.0 0.0 0.8 -7 4
```

点**另存为 PCD**下载新的 `*-edited.pcd`。输出采用小端 binary，沿用主文件字段、视点及完整记录，点数改变后展开为单行。原文件不会被改写。下载是否完成请以浏览器为准。

**仅框选预览点**沿用按点号编辑。删除影响选中的点号，**只留选中**会舍弃全部未选记录，包括未显示的点。大文件预览点编辑按点号合并连续区间，一次最多拼接 16,384 段。导出后可用 `moonpcd check` 核对整份文件。

操作参考了 [CloudCompare 的交互分割](https://cloudcompare.org/doc/wiki/index.php?title=Interactive_Segmentation_Tool)和[点云合并](https://cloudcompare.org/doc/wiki/index.php?title=Merge)、[MeshLab 的删除选中顶点](https://pymeshlab.readthedocs.io/en/latest/filter_list.html#meshing-remove-selected-vertices)以及 [Open3D 按索引保留和反选](https://open3d.org/docs/release/tutorial/geometry/pointcloud_outlier_removal.html)。快捷键为本查看器的设计。

## 框选和滤波

1. 选择**框选全部原始点**，再拖出一个矩形。此模式每次替换上一选区，贯穿遮挡。使用拖框起点的相机、视口和预览归一化，投影在线性屏幕矩形边界上的点也算命中。相机后方以及 XYZ 含 NaN 的记录不命中。Spark 渲染下切换此模式会先回到深度点视图。
2. 扫描后比较**预览选中**和**全量命中**。即使预览命中为零，也能应用存在全量命中的选区。选择**删除选中**或**只留选中**，确认点数后才生成结果。扫描或生成过程中可点**取消处理**。成功后可撤销、重做并另存，或重新打开下载文件复核。
3. **滤波**输入参数并计算可保留点数。确认**只留选中**后才应用。恢复任一步后可以重新计算。

| 滤波 | 参数和边界 | 数据规模与工作量 |
| --- | --- | --- |
| 字段范围 | 字段分量、有限上下界，含边界。NaN 不命中。 | 小端 binary 逐块线性扫描，可处理大文件。 |
| 体素降采样 | 正边长。每格保留原序第一条完整记录。负坐标用向下取整。 | 最多 100 万输入点，有效负载最多 64 MiB。预期线性时间，额外空间随点数和占用体素增加。 |
| 半径离群点 | 正半径和其他邻居最少数量。半径边界含在内。重合记录分别计数。 | 最多 20 万输入点。树构建和查询在后台运行。 |
| 统计离群点 | 1–64 个其他邻居，非负标准差倍数。根据近邻平均距离及全局样本标准差判定。 | 最多 20 万输入点。近邻搜索使用空间索引。 |

三种空间滤波跳过坐标含 NaN 的记录。两个离群点方法累计访问 2,000 万个树节点后返回超限错误。它们也受 64 MiB 解码负载限制。

全量框选和字段范围先统计、确认后再次读取。小端 binary 每块最多 4 MiB，合计最多 16,384 块。每块校验所有字段。稀疏选区引用原始分片，密集交错选区逐块压实。超过 64 MiB 的输出将压实块暂存在浏览器 IndexedDB 中，需要本地配额。正常结束、失败、取消及换文件会清理操作的临时数据库。浏览器关闭或进程中断后可通过该浏览器的站点数据设置清理。ASCII 和 LZF 仍受整文件限制。达到上限或出现坏记录时，当前文件保留在应用前的状态。

## 查看大文件中的指定点

用**打开 PCD** 选择一个小端 `DATA binary` 文件。数据区超过 64 MiB 时，查看器自动切换到**分块概览**。例如命令行报告第 67,108,864 点发生变化，在原文件的**当前文件点号**输入 `67108864`，按回车或点击**定位**。右侧显示这个点的完整字段，画面显示文件中点序相邻的一段记录。点击**返回概览**可重新查看全局抽样。点序相邻的记录在空间中可能相距很远。

浏览器先读前 64 KiB。MoonBit 按字段布局计算记录大小，核对文件长度，再将点序分成最多 256 段，每段选取一个连续区间，覆盖首尾点。浏览器用 `File.slice` 读取区间。定位时只取包含目标点的一个连续区间。标准版和 Spark 版在分块模式下均限制为每次 8 MiB 点记录，另加文件头探测。

**高清预览**适合地形等连续表面。默认快速模式最多取 30,000 点，勾选后最多取 240,000 个原始点，点大小初值从 2.4 调到 3.8。两档分别记住点大小。点选定位时，高清模式也会扩大连续读取范围。加密后首次绘制需要更多内存和时间，窄缝可能显得更细。检查稀疏回波或轮廓时可切回快速模式，或在显示设置中调小点径。该模式不修改原文件，也不生成新点。

**概览只校验文件头、文件长度及被抽到的记录。** 未抽到的错误值可能在定位时才被发现。预览中 XYZ 含 NaN 的记录不参与绘制，仍可按原始点号查值。需要逐点校验或比较大文件时，请运行命令行 `check` 或 `diff`。查看器不会读取本地文件以外的关联数据。

## 看轮廓与遮挡

- **深度点 · WebGL2**用实心圆点写深度和点号。点选优先读取实际显示在前层的像素，再在附近查找可见点。
- **深度轮廓 EDL**根据相邻有效像素的深度差压暗靠后的边缘。默认 0.8，调到 0 可只看深度遮挡与已启用的表面光照。空白像素不参与计算，效果依赖点在当前视角下的像素密度。[Eye-Dome Lighting 原理](https://www.kitware.com/eye-dome-lighting-a-non-photorealistic-shading-technique/)
- **自适应表面点**根据邻域平面和点间距绘制有界的小圆盘，每个像素按圆盘的斜面写入深度。邻居不足、细线状或视角过斜时用独立圆点绘制。可关闭它，查看同一深度模式下的普通圆点。
- **表面光照**只给通过邻域平面性检查的原点估计方向并着色。所有渲染方式使用相同的已解码点中心，并保留原始值。
- **原始方点 · Canvas**随时可切换。WebGL2 初始化、帧缓冲创建或上下文出错时自动降级。框选按屏幕投影取点，包括被遮挡的点。
- **原始 RGB**读取单分量无符号 `r/g/b`，也识别全名 `red/green/blue`。U8 和 U16 分别以 255 和 65535 为满量程。`rgb/rgba` 为 U32 时取低 24 位的 RGB。点记录按源字段展示。

## 可选的 Spark 原色高斯模式

```sh
npm ci --prefix integrations/viewer/spark
node integrations/viewer/spark/build.cjs
python3 integrations/viewer/build.py --spark
```

双击 `_build/moonpcd-spark.html`，打开含 RGB 的 PCD，在**显示设置**里切换 **原色高斯 · Spark**。Chrome 或 Chromium 需要支持 WebGL2。构建时下载的 Spark 2.4.0、Three.js 0.180.0 和 WASM 在 HTML 内，离线打开后文件和渲染均在浏览器内处理。标准版和 Pages 构建无需安装 Spark。[Spark 的程序化接口](https://sparkjs.dev/docs/procedural-splats/)

每个有效 XYZ 和 RGB 生成一个高斯，Spark 按视深排序并做透明合成。浏览器 Worker 从距离加权的 XYZ 协方差求局部法线，并根据切平面内两个方向的近邻间距分别确定高斯宽度。连续面有双侧支持时保留覆盖面积下限，减少采样行之间的断缝。沿局部边界只收窄跨边方向。点偏离拟合平面、近邻支持不足或局部更接近线状时，用紧凑的等轴高斯。整个流程不包含图像输入、网格重建或模型训练。

勾选 **Spark 深度轮廓** 可开启 EDL。额外的深度通道沿用颜色通道的高斯与相机，以通过透明度阈值的前层深度作轮廓增强。两边都有有效深度的像素才参与比较。它能强调墙体与门洞的相对深度边界，透明混合仍可能软化细边，稀疏区和被遮挡表面也可能残留透底。原始点、EDL 和高斯沿用同一个透视相机。Spark 模式的点选读取深度点 ID 缓冲，返回可见原始点及字段值。框选使用原始坐标投影。

Spark 版的整文件单独预览上限是 600,000 点与 32 MiB 样本记录。首次构建大点云的邻域和排序会增加等待时间。选择标量着色或比较文件时使用深度点或 Canvas，整文件比较最多显示 30,000 点。报告定位支持下文的高清局部比较。Spark 无法初始化时回退到可用的点渲染。

### 复现实扫样例

取 Brendan Harmon 的 **Christmas Fern**（*Polystichum acrostichoides*），Faro Focus 地面激光扫描。使用 Cloud Forest 1.0.2 归档里的 `cloud-forest/polystichum-acrostichoides-01/polystichum-acrostichoides-01-m.pcd` 成员。该成员为 299,090 点的密度版本，浏览器使用其中全部有效 XYZ 和 RGB。样本许可为 CC0 1.0。[采集记录](https://xyz.cct.lsu.edu/polystichum-acrostichoides-01/) · [Zenodo 下载及许可](https://zenodo.org/records/8210022)

从归档提取成员后，按如下方式生成内嵌样本的离线版。转换保留 XYZ 的原始 float32 字节和 RGB 三个字节的原值，去掉了填充字段和打包色字的最高字节。

```sh
python3 integrations/viewer/spark/cloud_forest_rgb.py \
  _build/spark/fern.pcd _build/spark/fern-rgb.pcd
python3 integrations/viewer/build.py --spark --sample _build/spark/fern-rgb.pcd \
  --sample-label '圣诞蕨激光扫描 · LSU Cloud Forest（CC0）'
```

| 文件 | SHA-256 |
| --- | --- |
| 归档中的 `-m.pcd` | `d503063eab5a8b7ff0268b96ae6e28a45959a7ac1e7f1b67f52eb4b808b0ed1f` |
| `fern-rgb.pcd` | `04f196ce101e754a849d4f26a36b5a110c719b51db1ff49bd6deb051650a300f` |

### 复现 Waldeck 城堡实扫对照

Manuel Caputo 使用 FARO Focus3D X 130 采集 Waldeck 城堡遗址的 38 站扫描。作者发布的 PLY 含 13,983,769 个顶点，已由作者降采样。只下载文件头和前 500,000 条顶点记录，以 `Y ≤ 10.5`、`Z ≤ 4.5` 保留邻近石墙，裁去远处断墙和高处树冠。保留部分含 474,444 条有效记录，所有渲染模式都用同一份记录。转换保留 XYZ 字节、RGB 字节和保留点的相对顺序。作者允许非商业或科研使用，本地预览构建不附带归档数据。[采集、下载与使用条款](https://caputo.de/3dscans/#ruine-waldeck)

```sh
mkdir -p _build/spark-round2
curl -fL --range 0-7500264 https://caputo.de/3dscans/waldeck.ply \
  -o _build/spark-round2/waldeck-window.ply
python3 integrations/viewer/spark/waldeck_rgb.py \
  _build/spark-round2/waldeck-window.ply _build/spark-round2/Waldeck.pcd \
  --y-max 10.5 --z-max 4.5
python3 integrations/viewer/build.py --spark --sample _build/spark-round2/Waldeck.pcd \
  --sample-label 'Waldeck 城堡石墙 · Manuel Caputo / Faro Focus3D' \
  --output _build/spark-round2/Waldeck-Spark.html
```

| 校验内容 | SHA-256 |
| --- | --- |
| 源顶点区段（字节 265 至 7,500,264） | `7affca98b4e5bf5ebaf347b6bf2ce6d48919df27630296cdc18bfa9a5b851a3a` |
| 裁切后的顶点区段 | `739e4dca53c6899a04c6669638f77990f9c72835218e8d67cb3ea75b28a99bbc` |
| `Waldeck.pcd` | `721ae417c7be9d47365c63808274956c56e4a947f3af90075b7237a093a056aa` |

## 比较两份点云

点 **比较 PCD**，分别选变更前和变更后文件。也可在同一个窗口点 **试用道路差异**。内置对比修改了一辆车的强度和速度，共 430 个变化点、860 个变化分量。

比较调用 MoonPCD 的 `Cloud::compare`，按原始点序配对，用字段名对齐重排的声明。点数、字段名、类型和分量数必须兼容。宽高和视点差异单独计数。负零和正零算变化，对应位置的 NaN 算相同。点数或字段不兼容时，面板说明原因并预览变更后文件。

**着色数据**可在变更前后切换，两端共用色标，坐标保持在变更后位置。粉色描边在可见变化点的外缘，保留内部的字段颜色。点击后面板按分量显示前后值，下面保留变更后文件的字段记录。变更后坐标无效时尝试使用变更前坐标。两侧都无有效坐标的点仍计入差异统计。

## 从命令行报告复查原始点

下面的命令在新目录生成两份同名地形点云，每份数据区为 1 MiB。运行前请先按本文开头的步骤构建查看器。如要实测 1 GiB 文件，在生成命令末尾加 `--mib 1024`，另选一个新目录，并预留超过 2 GiB 的磁盘空间。

```sh
set -eu
dir=_build/terrain-review
python3 integrations/viewer/make_report_demo.py "$dir"
moon build cmd/moonpcd --target native
code=0
_build/native/debug/build/cmd/moonpcd/moonpcd.exe diff-dir \
  "$dir/before" "$dir/after" --jsonl > "$dir/diff.jsonl" || code=$?
test "$code" = 4
```

1. 返回码 4 表示发现差异。打开查看器，点 **比较 PCD**，依次选 `before/terrain.pcd`、`after/terrain.pcd` 和 `diff.jsonl`。选择第二条，点 **核对并定位**。默认样例会选中第 32,769 点，1 GiB 样例对应第 33,554,433 点，`intensity` 均从 20.25 变为 21.5。
2. 右侧可切换同一路径下的其他报告明细。查看器分别探测两份文件的前 64 KiB，再按相同点序读取连续区间。每份最多读 8 MiB 记录，快速档最多 30,000 点，高清档最多 240,000 点。差异数量只统计当前区间。手动输入报告外的点号时，界面会注明“手动定位”。
3. 如果连续点号跨过远处的地块，勾选 **聚焦定位点**。查看器从已读区间的可绘制点中，按三维直线距离选最近的 8,192 个点，包含定位点。使用变更后坐标，变化点坐标无效时沿用变更前坐标。距离相同按原点序取舍。聚焦无需重读文件，区间外可能还有更近的点。可切到高清档扩大读取范围。
4. 要查看点号相隔很远、实际位置却相邻的点，点 **查找全文件近邻**。中心点号见按钮旁的提示。想换中心，先输入新点号并定位，或切换报告明细。可随时取消搜索，完成后点 **返回点序区间** 恢复原来的范围。

**全文件近邻的范围**　查看器只按变更后的 XYZ 计算三维直线距离，取最多 8,192 个点（含中心点，每份选出的记录不超过 8 MiB）。重合点优先保留中心点，其余同距离点按较小点号取舍。遇到 XYZ 中含 NaN 的点就跳过，中心点坐标无效则停止。两份文件按原点号取回这些记录，保持原点序。若两份文件的点序变了，需先在外部对齐。差异数只覆盖本次取回的点。

**首次和后续查询**　只有主动查询时，后台线程才会遍历变更后文件，按每块最多 1 MiB 验证记录并建立空间索引。每块存 6 个双精度边界值，共 48 字节，最多 131,072 块。查询中止或失败时保留原视图，未完成的索引不会复用。下次在同一份已打开的文件中查询时，只有确定不可能入选的块才会跳过。重新选择文件或刷新页面需要重建索引。点序很分散时仍可能读遍所有块。界面统计两份文件的头部、搜索和取回记录时请求的全部字节，包含合并相邻读取时跨过的间隔。变更前文件未做全量检查。

**点号很分散时**　扫描变更后文件时，MoonPCD 直接保留入选记录的原始字节。确定近邻后，只需回读变更前文件。间隔不超过 8 KiB 的记录可以合并读取，单段最多 1 MiB，最多同时读取 8 段。返回的数据按原点号填回对应位置，面板显示已读段数。入选记录的 8 MiB 预算只针对单侧原始记录，未包含索引、读取缓冲、临时副本和绘制开销。

**报告能核对什么**　只接受两份带 XYZ 的小端 `DATA binary` 文件。核对文件名、各自的头部与长度、总点数、字段兼容性、报告点号和指定分量的前后值。点号从 1 开始，分量从 0 开始。报告路径只作提示，不会自动打开本机路径。同名文件在该点碰巧相同仍可能通过，不能据此确认整份文件的身份、点序或其他点的值。需要全量结论时重新运行命令行。命令行默认严格比较，允许字段重排时显式加 `--by-name`。查看器局部比较按名称对齐。

报告上限为 4 MiB、4,096 条可定位明细。大报告可保留目标文件对应的完整 JSON 行。只列出 `points_compared=true` 的 `component` 明细。报告仅含元数据差异，或 `--limit` 截掉所需明细时，查看器无法从中恢复该点。

## 预览边界

除上述 binary 分块预览和报告定位外，整文件输入最多 128 MiB，解码后的紧密点记录最多 64 MiB。ASCII 和 binary_compressed 仍按整份文件校验、解码再采样。标准版最多保留 30,000 点及 8 MiB 样本记录。采样可能遗漏稀疏目标，色标和框选只反映预览点。点云必须包含名称为 `x`、`y`、`z` 的单分量坐标字段。

未附报告时，比较模式先读取两份文件并统计全部差异。超过显示上限时，变化点和未变点分别按点序取样，优先保留稀少的变化点。面板分别显示全量变化点数和视图中高亮的点数。每个输入仍受上述文件和解码大小限制。

标准查看器使用原生 WebGL2 和 Canvas。点很稀疏时 EDL 的轮廓提升有限，局部法线在密度变化和交界处也可能不稳定。

## 浏览器回归

构建 HTML 后，下面的命令使用已有 Chrome 或 Chromium 从 `file://` 打开它。脚本检查前后层的可见颜色和点选值、EDL、自动降级、双文件差异和共用色标，以及大文件中单个变化点的保留。设置 `VIEWER_SCREENSHOT` 可保存初始画面，设置 `VIEWER_DIFF_SCREENSHOT` 可保存点选差异的画面。

```sh
npm --prefix _build/browser install --no-audit --no-fund playwright-core@1.57.0
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_browser.cjs
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_large.cjs
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_edit.cjs
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_report.cjs
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  VIEWER_REPORT_DIR=_build/terrain-review node integrations/viewer/check_spatial.cjs
node integrations/viewer/spark/check_surface.mjs
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/spark/check_browser.cjs
```

`check_edit.cjs` 检查选区、删点、粘贴、重排追加和下载回读，并以逻辑 1 GiB 文件核对跨区间编辑。可用 `make_report_demo.py` 生成 `--mib 68` 地形，将环境变量 `VIEWER_EDIT_FILE` 指向生成的 `before/terrain.pcd`，追加一次真实磁盘下载，逐字节核对删去中间一点后的所有剩余记录。

`node integrations/viewer/check_full_edit.cjs` 使用临时合成文件和离线 Chrome。它用独立真值对照点号、原始记录、视点及四种滤波结果，并检查未抽样命中、镜头变化、取消、切换与坏记录。默认生成 68 MiB 实文件，`FULL_EDIT_MIB=1024` 重做 1 GiB 测试。需要相应的临时磁盘空间来保存输入、压实块和下载。浏览器与 `playwright-core` 使用本节相同的本机配置。

`check_large.cjs` 用共享数据块构造 1 GiB 和 96 MiB 浏览器文件，检查读取预算、点号、原始属性和异常恢复。如需另测本机文件，预留至少 1 GiB 的临时空间，在相同的 Node 和 Chrome 环境运行 `node integrations/viewer/benchmark_large.cjs`。脚本写入 67,108,864 个合成彩色地形点，连续三轮打开概览和定位末点，完成后清理文件。小端 binary 点记录每点 16 字节，末点的 `ring` 为 151。

`check_report.cjs` 用两份逻辑大小为 1 GiB 的合成文件检查首中尾、重排字段、同坐标点、错误文件和过期报告。若已生成上面的地形文件和命令行报告，设置环境变量 `VIEWER_REPORT_DIR=_build/terrain-review` 会追加磁盘文件测试，分别核对前后读取量和局部近邻，并记录耗时与主页面堆快照。

`check_spatial.cjs` 需要上面生成的地形文件与报告。脚本用独立的 Node.js 全扫描逐一核对首、中、尾三个位置的入选点号，对中间点再查一次，记录冷启动与复用索引时的耗时、实际切片读取量和索引字节数。主页面堆快照不含后台线程，不能当作峰值内存。另测跨块等距、无效坐标、取消、同名文件更换及区间外的坏数据。设置 `SPATIAL_LOCAL_SCREENSHOT` 和 `SPATIAL_SCREENSHOT` 可分别保存点序区间聚焦与全文件近邻画面。

另跑一次 1 GiB 样例并设置 `SPATIAL_HEAP=1`，可通过 Chrome 调试协议每 50 毫秒采样一次首次查询的 Worker。输出的 `workerHeap.maxUsed` 和 `maxBacking` 分别表示采样时 JS 堆使用量和外部缓冲等存储的最大字节数。两者可能出现在不同时间，采样也可能漏掉瞬时峰值。计时对照请关闭此选项。

### 对比有序和乱序文件

在仓库根目录运行。测试会在 `_build` 下创建临时目录，每次写入两份合成文件，结束后清理。默认每份 128 MiB，按行存放和打乱点序各测一次。运行 1 GiB 用例前请预留超过 2 GiB 空间。

```sh
export NODE_PATH="$PWD/_build/browser/node_modules"
export CHROME_BIN="$(command -v google-chrome)"
SPATIAL_TRIALS=3 node integrations/viewer/benchmark_spatial.cjs
SPATIAL_LAYOUT=shuffled SPATIAL_MIB=1024 node integrations/viewer/benchmark_spatial.cjs
SPATIAL_LAYOUT=shuffled SPATIAL_STRIDE=128 SPATIAL_HEAP=1 node integrations/viewer/benchmark_spatial.cjs
```

命令末尾可以依次传入旧版和新版 HTML 路径。脚本用同一对文件分别运行两个版本，多轮时交替执行顺序。每轮首次查询后返回点序区间，再查同一点。两种点序对应同一片平面网格。按行存放时，中心位于地块边界附近。脚本按坐标独立枚举中心周围的候选点，再按该文件的原点号处理等距情况，逐个核对 8,192 个点的点号、两侧坐标、强度和宽字段末分量。改变点序会改变等距点的取舍。

`visited` 是本次扫描的块数。`gatherReads` 和 `gatherBytes` 只统计回读阶段的请求次数和字节数。`postScanMs` 包含结果排序、打包、回读和校验比较。`viewMs` 从创建工作线程前计至场景数据更新，不含打开文件、初次定位及等待画面呈现。首次查询指页面尚未建立索引，测试不清除系统文件缓存。

要保留一对乱序文件手动复查，可在已设置上述 Node 环境后运行以下命令。`SPATIAL_DEMO_DIR` 必须指向尚不存在的新目录。此模式只生成文件，报告由原生命令行实际比对产生。选择两份 `grid.pcd` 和报告后，可定位第 86,273 点的强度变化。

```sh
dir=_build/shuffled-demo
SPATIAL_DEMO_DIR="$dir" SPATIAL_MIB=32 SPATIAL_STRIDE=128 node integrations/viewer/benchmark_spatial.cjs
moon build cmd/moonpcd --target native
code=0
_build/native/debug/build/cmd/moonpcd/moonpcd.exe diff-dir \
  "$dir/before" "$dir/after" --jsonl > "$dir/diff.jsonl" || code=$?
test "$code" = 4
```

单文件计时从浏览器收到文件或定位事件开始，报告计时从发起提交或切换明细开始，均到界面更新后再等待两个动画帧。文件生成耗时不计入，未清空磁盘缓存。`bytesRead` 与报告测试的 `bytes` 是页面申请的点云字节总量，包含头部探测，系统预读不计入。`mainJsHeapAfter` 仅为操作后主页面的 JS 堆快照，不能据此推算浏览器峰值内存。
