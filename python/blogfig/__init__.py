"""文章配图用的 plotly 样式。notebook 的第一个 cell 里写：

    import blogfig

    blogfig.setup()

之后这个 notebook 里画出来的图就是网页上浅色模式的样子：本站的色板、图例横排在图的上方、
同样的边距和线宽。画图的 cell 里只管数据和编码方式，不要再设 template。

网页端（主题的 js/plugins/plot.js）沿用这里的版式，只换掉跟页面有关的东西：字体、
背景透明、文字和网格的颜色跟着页面走，深色模式下把色板里的颜色逐个换成深色的。
所以需要自己指定颜色时，用下面色板里的颜色，深色模式才会跟着变。

多格的图在窄屏上会挤成一团。blogfig.responsive 把同一张图按几种版式（比如 1×6、2×3、下拉菜单切换）
各画一遍，网页按容器的宽度挑一种；blogfig.tabs 把多列的图改成一次看一列、用下拉菜单切换。见 responsive.py。

setup() 还会注册 %%tikz，在 notebook 里预览 TikZ 图，见 tikz.py。
notebook 文章怎么写，见 pandoc/ipynb2md.js 开头。
"""

import plotly.graph_objects as go
import plotly.io as pio

from .responsive import responsive as responsive
from .responsive import tabs as tabs

# 本站的浅色色板。深色的那一套在主题的 js/plugins/plot.js 里，两边按位置一一对应，个数要一致。
#   COLORWAY    区分类别，按顺序取
#   SEQUENTIAL  表示数值大小：单一色相，接近 0 的一端向背景色靠拢
#   DIVERGING   表示正负：冷暖两端，中间是中性灰
# 三组颜色互不重复，网页端换色时才不会认错。
COLORWAY = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"]
SEQUENTIAL = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"]
DIVERGING = ["#1b64be", "#519ced", "#b6d5f8", "#efefef", "#f6b5b5", "#e55a5b", "#b12a2c"]

# 页面浅色模式下的几种颜色，只影响 notebook 里的预览和 PDF，网页端会换成页面当时的颜色
INK = "#333333"  # 标题、悬浮提示
INK2 = "#4d4d4d"  # 坐标轴、图例
GRID = "#e3e5e8"  # 网格线
RULE = "#cccccc"  # 轴线、刻度
PAPER = "#ffffff"


def _template() -> go.layout.Template:
    lines = {"gridcolor": GRID, "linecolor": RULE, "zerolinecolor": RULE, "tickcolor": RULE}
    axis = {**lines, "automargin": True, "title": {"standoff": 12}}
    axis3d = {**lines, "showbackground": False}
    colorbar = {"outlinewidth": 0, "thickness": 12, "len": 0.8, "ticklen": 0}
    return go.layout.Template(
        layout={
            "font": {"size": 13, "color": INK2},
            "title": {"font": {"size": 15, "color": INK}, "x": 0, "xref": "paper", "xanchor": "left"},
            "paper_bgcolor": PAPER,
            "plot_bgcolor": PAPER,
            "colorway": COLORWAY,
            "colorscale": {"sequential": SEQUENTIAL, "sequentialminus": SEQUENTIAL, "diverging": DIVERGING},
            "coloraxis": {"colorbar": colorbar},
            "margin": {"l": 56, "r": 24, "t": 32, "b": 48},
            "xaxis": axis,
            "yaxis": axis,
            "scene": {"xaxis": axis3d, "yaxis": axis3d, "zaxis": axis3d},
            # 图例横排放在图的上方，不占图的宽度
            "legend": {"orientation": "h", "x": 0, "xanchor": "left", "y": 1.02, "yanchor": "bottom"},
            "hoverlabel": {"bgcolor": PAPER, "bordercolor": GRID, "font": {"color": INK}},
            "barcornerradius": 4,
            "annotationdefaults": {"font": {"color": INK2}, "arrowcolor": RULE},
        },
        data={
            "scatter": [{"marker": {"size": 8}, "line": {"width": 2}}],
            "heatmap": [{"colorbar": colorbar}],
            "contour": [{"colorbar": colorbar}],
            "surface": [{"colorbar": colorbar}],
            # 平行坐标的线不走 coloraxis，色阶要单独给
            "parcoords": [{"line": {"colorscale": SEQUENTIAL, "colorbar": colorbar}}],
        },
    )


def setup() -> None:
    """让之后画的 plotly 图都用本站的样式，并且在 notebook 里存成构建时能取出来的格式；注册 %%tikz。"""
    pio.templates["site"] = _template()
    pio.templates.default = "site"
    # 图在 notebook 的输出里存成 application/vnd.plotly.v1+json：VS Code 能直接显示，
    # pandoc/filters/plot.lua 构建时取的也是它。不靠 plotly 自己猜运行环境，免得换个地方跑存的格式就变了。
    pio.renderers.default = "plotly_mimetype"

    from . import tikz

    tikz.register()
