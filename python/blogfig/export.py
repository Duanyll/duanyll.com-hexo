"""把一张 plotly 图导出成一页 PDF，给文章的 PDF 版用。由 pandoc/filters/plot.lua 调用：

    uv run python -m blogfig.export 图.plotly.json 图.pdf 宽 高

宽和高是像素。随宽度换版式的图（responsive.py）按导出的宽度挑版式，高度用那种版式自己的。
导出靠 kaleido 驱动本机的 Chrome。
"""

import json
import sys

import plotly.io as pio

from .responsive import pick


def main() -> None:
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    source, target, width, height = sys.argv[1:]
    with open(source, encoding="utf-8") as f:
        figure = json.load(f)
    responsive = "blogfig" in (figure.get("layout", {}).get("meta") or {})
    figure = pick(figure, int(width))
    if responsive and figure["layout"].get("height"):
        height = figure["layout"]["height"]
    fig = pio.from_json(json.dumps(figure))
    fig.write_image(target, format="pdf", width=int(width), height=int(height))


if __name__ == "__main__":
    main()
