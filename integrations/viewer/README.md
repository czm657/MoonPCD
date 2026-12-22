# MoonPCD 点云查看器

在仓库根目录运行一条命令。需要 MoonBit 和 Python 3，Windows 可在 WSL 中构建。

```sh
python3 integrations/viewer/build.py
```

用浏览器打开生成的 `_build/moonpcd-viewer.html`。它是独立 HTML，可复制到另一台机器离线打开。初始场景包含 4,972 个合成道路回波。**设备近景**载入 17,637 点的合成泵组，包含圆筒、凸缘、细栏杆和彼此遮挡的部件。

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

Spark 版的单文件预览上限是 600,000 点与 32 MiB 样本记录。首次构建大点云的邻域和排序会增加等待时间。选择标量着色或比较文件时使用深度点或 Canvas，比较上限仍为 30,000 点与 8 MiB。Spark 无法初始化时回退到可用的点渲染。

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

## 预览边界

输入文件最多 128 MiB，解码后的紧密点记录最多 64 MiB。查看器先用 MoonPCD 校验并解码整份文件，再按原始点序均匀取样，最多保留 30,000 点及 8 MiB 样本记录。采样后跳过 XYZ 含 NaN 的点。采样可能遗漏稀疏目标，色标和框选只反映预览点。点云必须包含名称为 `x`、`y`、`z` 的单分量坐标字段。

比较模式同样先读取两份文件并统计全部差异。超过显示上限时，变化点和未变点分别按点序取样，优先保留稀少的变化点。面板分别显示全量变化点数和视图中高亮的点数。每个输入仍受上述文件和解码大小限制。

标准查看器使用原生 WebGL2 和 Canvas。点很稀疏时 EDL 的轮廓提升有限，局部法线在密度变化和交界处也可能不稳定。超大文件流式预览尚未提供。

## 浏览器回归

构建 HTML 后，下面的命令使用已有 Chrome 或 Chromium 从 `file://` 打开它。脚本检查前后层的可见颜色和点选值、EDL、自动降级、双文件差异和共用色标，以及大文件中单个变化点的保留。设置 `VIEWER_SCREENSHOT` 可保存初始画面，设置 `VIEWER_DIFF_SCREENSHOT` 可保存点选差异的画面。

```sh
npm --prefix _build/browser install --no-audit --no-fund playwright-core@1.57.0
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_browser.cjs
node integrations/viewer/spark/check_surface.mjs
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/spark/check_browser.cjs
```
