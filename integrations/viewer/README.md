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

## 比较两份点云

点 **比较 PCD**，分别选变更前和变更后文件。也可在同一个窗口点 **试用道路差异**。内置对比修改了一辆车的强度和速度，共 430 个变化点、860 个变化分量。

比较调用 MoonPCD 的 `Cloud::compare`，按原始点序配对，用字段名对齐重排的声明。点数、字段名、类型和分量数必须兼容。宽高和视点差异单独计数。负零和正零算变化，对应位置的 NaN 算相同。点数或字段不兼容时，面板说明原因并预览变更后文件。

**着色数据**可在变更前后切换，两端共用色标，坐标保持在变更后位置。粉色描边在可见变化点的外缘，保留内部的字段颜色。点击后面板按分量显示前后值，下面保留变更后文件的字段记录。变更后坐标无效时尝试使用变更前坐标。两侧都无有效坐标的点仍计入差异统计。

## 预览边界

输入文件最多 128 MiB，解码后的紧密点记录最多 64 MiB。查看器先用 MoonPCD 校验并解码整份文件，再按原始点序均匀取样，最多保留 30,000 点及 8 MiB 样本记录。采样后跳过 XYZ 含 NaN 的点。采样可能遗漏稀疏目标，色标和框选只反映预览点。点云必须包含名称为 `x`、`y`、`z` 的单分量坐标字段。

比较模式同样先读取两份文件并统计全部差异。超过显示上限时，变化点和未变点分别按点序取样，优先保留稀少的变化点。面板分别显示全量变化点数和视图中高亮的点数。每个输入仍受上述文件和解码大小限制。

查看器使用原生 WebGL2 和 Canvas，构建 HTML 时无需额外 JavaScript 渲染依赖。点很稀疏时 EDL 的轮廓提升有限，局部法线在密度变化和交界处也可能不稳定。超大文件流式预览尚未提供。

## 浏览器回归

构建 HTML 后，下面的命令使用已有 Chrome 或 Chromium 从 `file://` 打开它。脚本检查前后层的可见颜色和点选值、EDL、自动降级、双文件差异和共用色标，以及大文件中单个变化点的保留。设置 `VIEWER_SCREENSHOT` 可保存初始画面，设置 `VIEWER_DIFF_SCREENSHOT` 可保存点选差异的画面。

```sh
npm --prefix _build/browser install --no-audit --no-fund playwright-core@1.57.0
NODE_PATH="$PWD/_build/browser/node_modules" CHROME_BIN="$(command -v google-chrome)" \
  node integrations/viewer/check_browser.cjs
```
