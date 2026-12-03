"""把一张 plotly 图导出成一页 PDF，给文章的 PDF 版用。由 pandoc/filters/plot.lua 调用：

    uv run python -m blogfig.export 图.plotly.json 图.pdf 宽 高

宽和高是像素。导出靠 kaleido 驱动本机的 Chrome。
"""

import sys

import plotly.io as pio


def main() -> None:
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    source, target, width, height = sys.argv[1:]
    fig = pio.read_json(source)
    fig.write_image(target, format="pdf", width=int(width), height=int(height))


if __name__ == "__main__":
    main()
