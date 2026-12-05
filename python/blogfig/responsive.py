"""随容器宽度换版式的 plotly 图。

plotly 自己没有断点：responsive 只把图拉伸到容器的宽度，子图按比例变窄，不会换行。
这里的做法是在 Python 里把同一张图按几种版式各画一遍，网页按容器宽度挑一种：

    def draw(cols):
        fig = make_subplots(rows=math.ceil(6 / cols), cols=cols, ...)
        ...
        return fig

    blogfig.responsive((1100, draw(6)), (560, draw(3)), (0, blogfig.tabs(draw(3), titles))).show()

每一项是（容器的最小宽度，图），从宽到窄排，最后一项的最小宽度写 0。几种版式画的必须是同一组
trace、顺序相同，只有版式不同（哪一格、图例、高度）。最宽的一种就是 notebook 里看到的图，其余的
存在它的 layout.meta 里：每种存整个 layout（不含模板）和每条 trace 跟最宽那种不一样的字段，
数据不重复存。高度用每种版式自己的 layout.height。

主题的 js/plugins/plot.js 按图所在容器的宽度挑版式，宽度跨过断点时重画；
blogfig.export 导出 PDF 时按导出的宽度挑。
"""

import copy
import json

import plotly.graph_objects as go
import plotly.io as pio


def _plain(fig: go.Figure) -> dict:
    return json.loads(pio.to_json(fig, validate=False))


def _patch(base: dict, other: dict) -> dict:
    """other 相对 base 改了哪些字段；base 有而 other 没有的字段记成 None。"""
    patch = {k: v for k, v in other.items() if base.get(k) != v}
    patch.update({k: None for k in base if k not in other})
    return patch


def responsive(*variants: tuple[int, go.Figure]) -> go.Figure:
    """把几种版式合成一张图，返回最宽的那种。variants 是（最小宽度，图），从宽到窄排。"""
    widths = [w for w, _ in variants]
    if widths != sorted(widths, reverse=True) or widths[-1] != 0:
        raise ValueError(f"最小宽度要从大到小排，最后一个是 0：{widths}")
    (_, primary), *rest = variants
    base = _plain(primary)
    entries = [{"min": widths[0]}]
    for width, fig in rest:
        other = _plain(fig)
        if len(other["data"]) != len(base["data"]):
            raise ValueError(f"{width}px 那种版式有 {len(other['data'])} 条 trace，最宽的有 {len(base['data'])} 条")
        layout = {k: v for k, v in other["layout"].items() if k != "template"}
        traces = [_patch(a, b) for a, b in zip(base["data"], other["data"])]
        entries.append({"min": width, "layout": layout, "traces": traces})
    primary.layout.meta = {"blogfig": {"variants": entries}}
    return primary


def pick(figure: dict, width: float) -> dict:
    """按容器宽度挑一种版式，返回画这种版式用的图（plotly 的 JSON）。和 plot.js 里的 pick 一样。"""
    variants = (((figure.get("layout") or {}).get("meta") or {}).get("blogfig") or {}).get("variants")
    if not variants:
        return figure
    index = next((i for i, v in enumerate(variants) if width >= v["min"]), len(variants) - 1)
    layout = dict(figure["layout"])
    del layout["meta"]
    if index == 0:
        return {**figure, "layout": layout}
    chosen = variants[index]
    data = []
    for trace, patch in zip(figure["data"], chosen["traces"]):
        trace = {**trace, **patch}
        data.append({k: v for k, v in trace.items() if v is not None})
    return {**figure, "data": data, "layout": {**chosen["layout"], "template": layout.get("template")}}


def _axis_key(ref: str) -> str:
    """trace 里的 "x3" -> layout 里的 "xaxis3"。"""
    return ref[0] + "axis" + ref[1:]


def tabs(fig: go.Figure, titles: list[str], height: int | None = None, legend_y: float = -0.22) -> go.Figure:
    """把多列的图改成一次只看一列，用下拉菜单切换。

    同一列的格子（x 轴的 domain 相同）是一页，这一页铺满整张图的宽度，各行的高度不变。所以 1 行 6 列的图
    会变成 6 页、每页一格；2 行 2 列的图变成 2 页、每页上下两格。titles 是各页的名字，从左到右，下拉菜单里
    显示它；图里文字和它相同、相对整张图定位的标注（make_subplots 的子图标题、列标题）会去掉。
    图原来如果有切换 trace 显示的菜单，和页组合成一个菜单，选项是“原来的选项 · 页”。
    菜单放在图的左上方，图例挪到图的下面，竖着排；legend_y 是图例的上沿，按绘图区的高度算，
    要在 x 轴的刻度和标题下面。
    """
    fig = go.Figure(fig)
    layout, data = fig.layout, fig.data
    refs = [(t.xaxis or "x", t.yaxis or "y") for t in data]
    panels = list(dict.fromkeys(refs))
    xdom = {x: tuple(layout[_axis_key(x)].domain or (0, 1)) for x, _ in panels}
    ydom = {y: tuple(layout[_axis_key(y)].domain or (0, 1)) for _, y in panels}
    columns = sorted(set(xdom.values()))
    if len(columns) != len(titles):
        raise ValueError(f"图里有 {len(columns)} 列，titles 给了 {len(titles)} 个")
    page = {ref: columns.index(xdom[ref[0]]) for ref in panels}  # 每一格在第几页
    trace_page = [page[r] for r in refs]

    # 每页铺满宽度；y 轴的刻度每格都显示，坐标轴标题按行补齐（原来只有第一列有）
    for direction in "xy":
        for x, y in panels:
            axis = layout[_axis_key(x if direction == "x" else y)]
            if direction == "x":
                axis.domain = [0, 1]
            else:
                axis.showticklabels = True
            if not axis.title.text:
                row = [layout[_axis_key(a if direction == "x" else b)].title.text
                       for a, b in panels if ydom[b] == ydom[y]]
                axis.title.text = next((t for t in row if t), None)

    # 后面几页的坐标轴叠在第一页同一行的那一格上（overlaying）：几页共用一个绘图区，
    # 不然每一格各画一层背景、各占一层鼠标事件，盖住下面那一页
    first = {ydom[y]: (x, y) for (x, y) in reversed(panels) if page[(x, y)] == 0}
    for x, y in panels:
        base = first.get(ydom[y])
        if page[(x, y)] and base:
            layout[_axis_key(x)].overlaying = base[0]
            layout[_axis_key(y)].overlaying = base[1]

    # 子图标题、列标题去掉；行标题（右边竖排的那种）改成横排，放在这一行的右上方，不然会压住铺满宽度的格子
    layout.annotations = [a for a in layout.annotations if not (a.xref == "paper" and a.text in titles)]
    row_titles = 0
    for a in layout.annotations:
        if a.xref == "paper" and a.textangle == 90 and (a.x or 0) > 0.9:
            top = next((d[1] for d in ydom.values() if d[0] <= a.y <= d[1]), a.y)
            a.update(x=1, xanchor="right", y=top, yanchor="bottom", textangle=0)
            row_titles += 1
    # 属于某一格的标注、形状只在那一页显示
    axes = {}
    for ref in panels:
        axes[ref[0]] = axes[ref[1]] = page[ref]

    def owner(item):
        for ref in (item.xref, item.yref):
            if ref and ref != "paper" and ref.split(" ")[0] in axes:
                return axes[ref.split(" ")[0]]
        return None

    owned = {kind: [owner(item) for item in layout[kind]] for kind in ("annotations", "shapes")}

    # 原来的菜单：每个选项给出每条 trace 显不显示
    base = [t.visible if t.visible is not None else True for t in data]
    options = [(None, base)]
    if layout.updatemenus:
        options = [(b.label, b.args[0]["visible"]) for b in layout.updatemenus[0].buttons]
    # 图例里有哪些项：同一个 legendgroup（没有就按名字）里有一条 trace 进图例，这一项就要
    key = [t.legendgroup or t.name for t in data]
    in_legend = {key[i] for i, t in enumerate(data)
                 if key[i] and (t.showlegend or (t.showlegend is None and t.type != "heatmap"))}

    def visible(i, shown, k):
        if trace_page[i] != k or shown[i] is False:
            return False
        return "legendonly" if "legendonly" in (shown[i], base[i]) else True

    buttons = []
    for label, shown in options:
        for k, title in enumerate(titles):
            vis = [visible(i, shown, k) for i in range(len(data))]
            seen, showlegend = set(), []
            for i in range(len(data)):
                first = vis[i] is not False and key[i] in in_legend and key[i] not in seen
                showlegend.append(first)
                seen.add(key[i]) if first else None
            relayout = {}
            for ref in panels:
                for a in ref:
                    relayout[f"{_axis_key(a)}.visible"] = page[ref] == k
            for kind, owners in owned.items():
                for j, o in enumerate(owners):
                    if o is not None:
                        relayout[f"{kind}[{j}].visible"] = o == k
            buttons.append({
                "label": title if label is None else f"{label} · {title}",
                "method": "update",
                "args": [{"visible": vis, "showlegend": showlegend}, relayout],
            })

    # 先显示第一个选项
    restyle, relayout = buttons[0]["args"]
    for i, t in enumerate(data):
        t.visible, t.showlegend = restyle["visible"][i], restyle["showlegend"][i]
    fig.update_layout(copy.deepcopy(relayout))
    # 直接赋值：update_layout 会把新菜单逐项合并进原来的菜单，原来的选项多的话标签会对不上
    # 有行标题时，第一行的标题在绘图区的上沿，菜单再往上让出一行
    layout.updatemenus = [{"buttons": buttons, "x": 0, "xanchor": "left", "y": 1, "yanchor": "bottom",
                           "pad": {"b": 32 if row_titles else 10}, "showactive": True}]
    fig.update_layout(
        legend={"orientation": "v", "x": 0, "xanchor": "left", "y": legend_y, "yanchor": "top"},
        margin={"t": 80 if row_titles else 56},
    )
    if height:
        fig.update_layout(height=height)
    return fig
