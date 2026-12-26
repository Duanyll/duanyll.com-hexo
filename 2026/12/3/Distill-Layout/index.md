---
title: Distill 版式演示
hidden: true
cover_icons:
  - lucide:layout-template
  - lucide:chart-spline
header-includes: |
  \usetikzlibrary{positioning, arrows.meta}
---

这是一篇占位文章，用来看宽版式和交互式图表在本站主题里的效果。正文是凑字数的，图里的数据都是假的。每一节演示一种版式，标题就是它的类名。

这篇文章本身是一个 Jupyter notebook：正文写在 markdown cell 里，图由 code cell 画出来，运行的结果存在 notebook 里，构建时直接取用。

版式的想法来自 [Distill](https://distill.pub) 和 al-folio 的 distill 模板：正文栏保持适合阅读的宽度，图表按需要突破它。本站的页面从左到右是侧栏、正文、右侧空白，侧栏吸附在视口上不随正文滚动，所以宽内容只往右伸；只有通栏的内容会经过侧栏，届时侧栏让开。

## 正文宽度

不加版式的图和正文一样宽。图是可以交互的：把鼠标移上去能看到每一步的数值，点图例可以隐藏某一条线，拖动可以放大。图的下方有一个「显示代码」，点开是画这张图的 cell。

::: {.figure}
![](/figures/3dc7c05a0eb82236147dfb57544ca3d22bf9f947.plotly.json)

三次训练的验证损失。加上 warmup 和余弦退火以后收敛得更快，最终的损失也更低。
:::

```{.python .cell-code}
runs = pd.read_csv(f"{DATA}/runs.csv")

fig = px.line(
    runs,
    x="step",
    y="loss",
    color="run",
    labels={"step": "训练步数", "loss": "验证损失", "run": ""},
)
fig.update_layout(hovermode="x unified")
fig.show()
```

占位段落。学习率在最初的若干步里从零线性升到设定值，之后按余弦曲线降下来。记第 $t$ 步的学习率为 $\eta_t$，总步数为 $T$，warmup 的步数为 $T_w$，则

$$
\eta_t = \begin{cases}
\eta_{\max} \dfrac{t}{T_w}, & t < T_w \\
\dfrac{\eta_{\max}}{2} \left( 1 + \cos \dfrac{\pi (t - T_w)}{T - T_w} \right), & t \ge T_w
\end{cases}
$$

占位段落。这一段没有实际的意思，只是为了让版面上有足够多的文字，好观察图和正文之间的距离、图注的位置，以及滚动时侧栏目录的高亮是不是跟得上。文字再多写一行，凑够三行的样子，这样段落看起来才像一个段落。

## l-body-outset

比正文略宽一点，两边各伸出去一小截，适合想稍微强调一下的图，或者差一点就放得下的代码。

::: {.figure .l-body-outset}
![](/figures/b35b9e75d8822c723102df381119431abb33bdfd.plotly.json){height=460}

训练结束时三类样本的二维投影。两个方向用同一把尺子。
:::

```{.python .cell-code}
points = pd.read_csv(f"{DATA}/embedding.csv")
final = points[points.epoch == points.epoch.max()]

fig = px.scatter(
    final,
    x="x",
    y="y",
    color="class",
    hover_name="id",
    opacity=0.7,
    labels={"x": "", "y": "", "class": ""},
)
# 两个方向用同一把尺子，投影里的距离才有意义
fig.update_yaxes(scaleanchor="x", scaleratio=1)
fig.show()
```

代码块、表格这些写在正文里的内容，用 `::: l-body-outset` 包起来：

::: l-body-outset

```python
def cosine_with_warmup(step: int, total: int, warmup: int, peak: float) -> float:
    """最初 warmup 步线性升到 peak，之后按余弦曲线降到 0。这一行特意写得很长，看看略宽一点的代码块能多放下多少个字符。"""
    if step < warmup:
        return peak * step / warmup
    progress = (step - warmup) / (total - warmup)
    return 0.5 * peak * (1 + math.cos(math.pi * progress))
```

:::

## l-page

向右伸进右侧的空白，左边仍然和正文对齐。窗口越宽伸得越远，最宽到 984 像素；窗口窄到右侧没有空白时，它就和正文一样宽。图注留在正文栏里。

并排的小图最需要宽度。下面三格共用纵轴，每一格是一种模型大小：

::: {.figure .l-page}
![](/figures/6e7fd77c48b90c1b732797d50b650fcf0b3856e1.plotly.json){height=360}

准确率随学习率的变化。AdamW 的最佳学习率比 SGD 小两个数量级左右，模型越大，峰值越高。
:::

```{.python .cell-code}
sweep = pd.read_csv(f"{DATA}/sweep.csv")

fig = px.line(
    sweep,
    x="lr",
    y="acc",
    color="optimizer",
    facet_col="model",
    log_x=True,
    markers=True,
    labels={"lr": "学习率", "acc": "准确率", "optimizer": "", "model": "模型"},
)
fig.update_yaxes(tickformat=".0%", range=[0, 0.9])
fig.update_xaxes(dtick=1, exponentformat="power")
# 每一格上方的标题默认是"模型=Small"，只留等号后面的；图例挪到这行标题的上面
fig.for_each_annotation(lambda a: a.update(text=a.text.split("=")[-1]))
fig.update_layout(legend={"y": 1.12})
fig.show()
```

占位段落。宽图之后回到正文，行宽没有变。读长文的时候眼睛沿着同一条左边线往下走，图往右多出去的部分落在余光里，不打断阅读的节奏。这一段同样没有实际的意思。

两张不相干的图想并排，用 pandoc 的分栏写法，再给整个分栏加上 `l-page`。围栏在这个 cell 里打开，隔着两个画图的 cell，在后面的 cell 里关上：

:::: {.columns .l-page}

::: column

::: {.figure}
![](/figures/33ed4e85661bf610ff995c5f72d1b67d0c1a328f.plotly.json){height=400}

混淆矩阵。猫和狗互相认错得最多。
:::

```{.python .cell-code}
matrix = pd.read_csv(f"{DATA}/confusion.csv", index_col=0)

fig = px.imshow(matrix, labels={"x": "预测类别", "y": "真实类别", "color": "样本数"})
# 格子之间留一条缝，用背景色分隔
fig.update_traces(xgap=2, ygap=2)
fig.update_xaxes(showgrid=False)
fig.update_yaxes(showgrid=False)
fig.show()
```

:::

::: column

::: {.figure}
![](/figures/59a22fbbd97b6973db7e28844bc8b441711b3757.plotly.json){height=400}

可靠性图。中间一段的柱子低于对角线，说明模型过于自信。
:::

```{.python .cell-code}
bins = pd.read_csv(f"{DATA}/calibration.csv")

fig = go.Figure()
fig.add_bar(x=bins.confidence, y=bins.accuracy, width=0.05, name="实际准确率")
# 完全校准时落在对角线上
fig.add_scatter(x=[0, 1], y=[0, 1], mode="lines", name="完全校准", line={"color": "#9c9c9c", "width": 1})
fig.update_xaxes(title="置信度", range=[0, 1], tickformat=".0%")
fig.update_yaxes(title="准确率", range=[0, 1], tickformat=".0%")
fig.show()
```

:::

::::

列很多的表格也可以放进来：

::: l-page

| 模型  | 参数量 | 层数 | 隐藏维度 | 注意力头数 | 学习率 | 批大小 | 训练步数 | Top-1 准确率 | Top-5 准确率 | 训练耗时 |
| ----- | ------ | ---- | -------- | ---------- | ------ | ------ | -------- | ------------ | ------------ | -------- |
| Small | 22 M   | 12   | 384      | 6          | 5e-4   | 1024   | 300 k    | 71.2%        | 90.4%        | 14 小时  |
| Base  | 86 M   | 12   | 768      | 12         | 5e-4   | 1024   | 300 k    | 78.3%        | 94.1%        | 31 小时  |
| Large | 307 M  | 24   | 1024     | 16         | 3e-4   | 512    | 300 k    | 83.0%        | 96.5%        | 96 小时  |

:::

以及多图并排：

::: {.gallery .l-page}
![](https://img.duanyll.com/img/1725195123578.jpg)
![](https://img.duanyll.com/img/1725195123586.jpg)
![](https://img.duanyll.com/img/1725195123565.jpg)
:::

## l-gutter

放进右侧空白的旁注。写在哪一段前面，就出现在哪一段的右边。窗口不够宽、右侧没有空白时，旁注回到正文里，左边画一条线。

::: l-gutter
这是一条旁注。补充说明、出处、一句题外话，放在这里不打断正文。
:::

占位段落。这一段的右边应该有一条旁注。旁注的字比正文小一号，颜色也浅一些，宽度跟着右侧空白走。正文照常往下排，不会因为旁边有东西而变窄。这一段写得长一点，好看出旁注和正文的第一行是不是对齐的，以及旁注比段落长的时候会发生什么。

::: {.figure .l-gutter}
![](/figures/a98001d57c7690a6ab8cc52541714ca5b9592934.plotly.json){height=160}

样本长度的分布，中位数在 180 个 token 左右。
:::

占位段落。旁注里也可以放图。右边这张小图是一个直方图，只有一百多像素高，没有纵轴，只为了给读者一个大致的印象。详细的数字应该写在正文里，或者放一张正文宽度的图。这张图的 cell 写了 `#| code: hide`，所以下面没有「显示代码」。

占位段落。旁注是浮动的，后面的正文会接着往下排。如果紧跟着一张宽图，宽图会等旁注结束之后再开始，两者不会叠在一起。这一段和下一段用来把页面撑长一些。

占位段落。再凑一段。读者滚动到这里的时候，侧栏的目录应该高亮在「l-gutter」这一项上。

## l-page-outset

比 `l-page` 再宽一点：左边伸出去一小截，右边几乎贴到视口的边缘。

下面这张图带播放按钮和滑块，可以看到三类样本是怎么随着训练分开的：

::: {.figure .l-page-outset}
![](/figures/996dc7a38592d082427543b1bb88e398a1c89e76.plotly.json){height=520}

同一批样本的投影随训练轮数的变化。点播放，或者拖动滑块。
:::

```{.python .cell-code}
fig = px.scatter(
    points,
    x="x",
    y="y",
    color="class",
    animation_frame="epoch",
    animation_group="id",
    hover_name="id",
    opacity=0.7,
    range_x=[-6, 6],
    range_y=[-5, 5],
    labels={"x": "", "y": "", "class": "", "epoch": "轮数"},
)
fig.show()
```

占位段落。动画的每一帧都在同一份数据文件里，画图的 cell 只有十几行，用的还是前面读进来的那张表。这一段没有实际的意思。

## l-screen

横跨整个视口。它是唯一会碰到侧栏的版式：滚动到它经过侧栏的位置时，被碰到的那几块侧栏会淡出，过去之后再回来。图注仍然和正文左对齐。

平行坐标图的轴越多越需要宽度。在任意一根轴上拖动可以筛选，线的颜色是最终的准确率：

::: {.figure .l-screen}
![](/figures/a36f021314e86be067090ffb1119b063655ad6df.plotly.json){height=460}

两百次超参数搜索。准确率高的那些线，学习率集中在 1e-4 到 1e-3 之间。
:::

```{.python .cell-code}
trials = pd.read_csv(f"{DATA}/hparams.csv")


def log_ticks(low: int, high: int) -> dict:
    # 取了对数的轴，刻度写回 10 的幂
    values = list(range(low, high + 1))
    return {"tickvals": values, "ticktext": [f"1e{v}" for v in values], "range": [low, high]}


fig = go.Figure(
    go.Parcoords(
        line={
            "color": trials.acc,
            "showscale": True,
            "colorbar": {"title": {"text": "准确率"}, "tickformat": ".0%"},
        },
        dimensions=[
            {"label": "学习率", "values": trials.log_lr, **log_ticks(-5, -2)},
            {"label": "批大小", "values": trials.batch.map(lambda b: b.bit_length() - 1),
             "tickvals": list(range(4, 10)), "ticktext": [str(2**k) for k in range(4, 10)]},
            {"label": "Dropout", "values": trials.dropout, "range": [0, 0.5]},
            {"label": "层数", "values": trials.depth, "range": [4, 24]},
            {"label": "权重衰减", "values": trials.log_wd, **log_ticks(-6, -2)},
            {"label": "准确率", "values": trials.acc, "tickformat": ".0%"},
        ],
    )
)
# 轴的名字写在轴的上方，默认的上边距放不下
fig.update_layout(margin={"l": 72, "r": 32, "t": 72, "b": 32})
fig.show()
```

占位段落。通栏的图经过之后，侧栏回到原位，目录的高亮也还在。这一段用来确认通栏内容前后的间距，以及色带的上下边界和正文之间留的空白是不是合适。

占位段落。再凑一段，让两张通栏的图之间隔开一些距离。连续的通栏内容会让侧栏反复出现又消失，实际写文章的时候应该避免。

## l-screen-inset

同样横跨视口，但两侧留出边距，适合不想贴边的内容。三维的图可以拖动旋转：

::: {.figure .l-screen-inset}
![](/figures/1ce9f722b94060b09f42e560fe3efe8cedc4e47e.plotly.json){height=560}

一个有两个极小值的损失曲面，底面是等高线的投影。
:::

```{.python .cell-code}
x = np.linspace(-3, 3, 90)
y = np.linspace(-3, 3, 90)
X, Y = np.meshgrid(x, y)
Z = (
    0.12 * (X**2 + Y**2)
    - 1.6 * np.exp(-((X - 1.2) ** 2 + (Y - 0.8) ** 2) / 0.9)
    - 1.1 * np.exp(-((X + 1.4) ** 2 + (Y + 1.1) ** 2) / 0.6)
    + 0.08 * np.sin(3 * X) * np.cos(3 * Y)
)

fig = go.Figure(
    go.Surface(
        x=x,
        y=y,
        z=Z,
        coloraxis="coloraxis",
        contours={"z": {"show": True, "usecolormap": True, "project": {"z": True}}},
    )
)
fig.update_layout(
    coloraxis={"colorbar": {"title": "损失"}},
    scene={
        "xaxis": {"title": "方向 1"},
        "yaxis": {"title": "方向 2"},
        "zaxis": {"title": "损失"},
        "camera": {"eye": {"x": 1.15, "y": -1.15, "z": 0.7}},
        "aspectratio": {"x": 1.4, "y": 1.4, "z": 0.7},
    },
    margin={"l": 0, "r": 0, "t": 0, "b": 0},
)
fig.show()
```

占位段落。三维图在触屏上不太好操作，实际使用时要考虑是否值得。这一段没有实际的意思。

## TikZ 大图

静态的示意图继续用 TikZ，写在 `%%tikz` 开头的 cell 里，在 notebook 里运行这个 cell 就能预览。图注和版式写在 `%|` 开头的注释里：

::: {.figure .l-page}
```{=latex}
\begin{tikzpicture}[
  node distance=10mm and 8mm,
  box/.style={draw, rounded corners=2pt, minimum width=19mm, minimum height=11mm},
  data/.style={box, fill=blue!8},
  op/.style={box, fill=orange!15},
  >={Stealth[length=2mm]},
]
  \node[data] (x) {输入图像};
  \node[op, right=of x] (enc) {编码器 $E$};
  \node[data, right=of enc] (z0) {$z_0$};
  \node[op, right=of z0] (noise) {加噪};
  \node[data, right=of noise] (zt) {$z_t$};
  \node[op, right=of zt] (unet) {去噪网络 $\epsilon_\theta$};
  \node[data, right=of unet] (zhat) {$\hat{z}_0$};
  \node[op, right=of zhat] (dec) {解码器 $D$};
  \node[data, right=of dec] (out) {输出图像};

  \node[data, above=of noise] (eps) {$\epsilon \sim \mathcal{N}(0, I)$};
  \node[data, above=of unet] (t) {时间步 $t$};
  \node[op, below=of unet] (text) {文本编码器};
  \node[data, left=of text] (prompt) {提示词};

  \draw[->] (x) -- (enc);
  \draw[->] (enc) -- (z0);
  \draw[->] (z0) -- (noise);
  \draw[->] (noise) -- (zt);
  \draw[->] (zt) -- (unet);
  \draw[->] (unet) -- (zhat);
  \draw[->] (zhat) -- (dec);
  \draw[->] (dec) -- (out);
  \draw[->] (eps) -- (noise);
  \draw[->] (t) -- (unet);
  \draw[->] (prompt) -- (text);
  \draw[->] (text) -- (unet);
  \draw[->, dashed] (zhat.north) -- ++(0, 30mm) -| node[pos=0.25, above] {采样时重复 $T$ 步} (zt.north);
\end{tikzpicture}
```

潜空间扩散模型的结构。蓝色是数据，橙色是运算。训练时只走实线，采样时沿虚线反复去噪。
:::

占位段落。TikZ 的图是构建时渲染成 SVG 嵌在页面里的，按原大显示。栏宽不够时等比缩小，最多缩到原大的 75%，再窄（比如在手机上）就左右滑动；这个下限可以用 `%| min-scale: 0.5` 这样的一行按图改。深色模式下整体反相。

## 代码和其他输出

画图的代码默认折叠在图的下面。想让代码直接出现在文章里，在 cell 开头写 `#| code: show`，`print` 的内容跟在代码后面：

```python
best = runs.groupby("run").loss.min().round(3)
print(best.to_string())
```

```
run
+ warmup             0.441
+ warmup + cosine    0.315
baseline             0.683
```

这个 cell 用的 `runs` 是文章开头那张图读进来的：整篇文章是同一个 Python 进程，数据读一次就够了。没有输出的 cell 不会出现在文章里，比如最前面 import 和设置样式的那一个。

## 这篇文章的文件

文章是一个 notebook，旁边有一个同名的目录放数据。Hexo 不会处理这个目录里的任何东西。

```
source/_posts/tech/
  2026-12-3-Distill-Layout.ipynb    文章：正文、代码和运行结果
  2026-12-3-Distill-Layout/
    data/                           原始数据
      runs.csv
      embedding.csv
      ……
```

图注、版式和高度写在画图的 cell 开头：

```python
#| caption: 准确率随学习率的变化。
#| layout: l-page
#| height: 360
sweep = pd.read_csv(f"{DATA}/sweep.csv")
fig = px.line(sweep, x="lr", y="acc", color="optimizer", facet_col="model")
fig.show()
```

构建时不运行代码，只取 notebook 里存着的输出。改完代码要把 cell 运行一遍再保存。

占位段落，文章到这里结束。
