"""%%tikz：在 notebook 里预览 TikZ 图。blogfig.setup() 会注册它。

    %%tikz
    %| caption: 图注
    %| layout: l-page
    \\begin{tikzpicture}
      \\draw (0, 0) circle (1);
    \\end{tikzpicture}

运行这个 cell 就画出图来，大小是原大（网页上栏宽够的时候也是这么大）。%| 开头的几行是给构建用的选项
（和 Python cell 里的 #| 一样，见 pandoc/ipynb2md.js），对 TeX 来说只是注释，预览用不到它们。

在 VS Code 里把这个 cell 的语言改成 LaTeX（点 cell 右下角的 Python），语法高亮和检查就按 LaTeX 来，
Python 的检查不再管它。%%tikz 这一行要留着，kernel 靠它认出这是 TikZ；它对 LaTeX 也只是注释。

渲染走的就是网页构建的那条路：调 pandoc 运行 pandoc/filters/tikz.lua，它再调 pandoc/tikz2svg.js。
所以这里看到的和网页上的一样，渲染结果也共用 .cache/tikz/ 这份缓存。
需要的宏包和 tikz 库写在 notebook 第一个 cell 的 front matter 里（header-includes），改完要先保存。

构建时不用这里存下的预览，而是拿 cell 里的源码重新走一遍 tikz.lua；PDF 里由 LaTeX 直接编译。
"""

import json
import os
import re
import subprocess
from pathlib import Path

import yaml
from IPython import get_ipython
from IPython.display import HTML, display

ROOT = Path(__file__).resolve().parents[2]
FILTER = ROOT / "pandoc" / "filters" / "tikz.lua"


def _notebook_path() -> str | None:
    """当前 notebook 的路径。kernel 自己不知道，要靠运行它的程序告诉：
    VS Code 设变量 __vsc_ipynb_file__，blogfig.run 设环境变量 BLOGFIG_NOTEBOOK，JupyterLab 设 JPY_SESSION_NAME。
    """
    shell = get_ipython()
    from_vscode = shell.user_ns.get("__vsc_ipynb_file__") if shell else None
    return from_vscode or os.environ.get("BLOGFIG_NOTEBOOK") or os.environ.get("JPY_SESSION_NAME")


def _preamble() -> str | None:
    """notebook 第一个 cell 的 front matter 里的 header-includes；找不到就是 None。"""
    path = _notebook_path()
    if not path or not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as file:
        cells = json.load(file).get("cells", [])
    if not cells:
        return None
    source = cells[0]["source"]
    front_matter = re.match(r"---\n(.*?)\n---", source if isinstance(source, str) else "".join(source), re.DOTALL)
    if not front_matter:
        return None
    includes = (yaml.safe_load(front_matter.group(1)) or {}).get("header-includes")
    return includes if isinstance(includes, str) else None


def tikz(line: str, cell: str) -> None:
    # 开头的 %| 选项不交给 TeX，这样送去渲染的内容和构建时一字不差，缓存才对得上
    lines = cell.split("\n")
    while lines and lines[0].startswith("%|"):
        lines.pop(0)
    source = "``````{=latex}\n" + "\n".join(lines).strip() + "\n``````\n"

    command = ["pandoc", "-f", "markdown", "-t", "html5", "--lua-filter", str(FILTER)]
    preamble = _preamble()
    if preamble:
        command += ["-M", f"header-includes={preamble}"]
    try:
        result = subprocess.run(command, input=source, capture_output=True, text=True, cwd=ROOT, check=False)
    except FileNotFoundError:
        print("找不到 pandoc。它要在 kernel 的 PATH 里，tikz.lua 还会用到 node。")
        return

    # tikz.lua 的输出：（第一张图前面带字体的样式表）<figure class="tikz ..." style="..."><svg>...</svg></figure>
    figure = re.search(r'^(.*?)<figure class="tikz[^>]*>(.*)</figure>\s*$', result.stdout, re.DOTALL)
    if not figure:
        # TeX 在第一个错误处停下，原因在日志的末尾
        log = (result.stderr.strip() or result.stdout.strip()).split("\n")
        print("TikZ 图渲染失败。TeX 日志的最后几行：\n")
        print("\n".join(log[-30:]))
        if _notebook_path() is None:
            print("\n（没有找到这个 notebook 的路径，所以没带上 front matter 里的 header-includes。）")
        return

    fonts, svg = figure.groups()
    # 图是按白底黑线画的，垫一块白底，深色主题下也看得清
    card = "display:inline-block;max-width:100%;overflow-x:auto;padding:12px;border-radius:6px;background:#fff"
    display(HTML(f'{fonts}<div class="mathjax_ignore tex2jax_ignore" style="{card}">{svg}</div>'))


def register() -> None:
    shell = get_ipython()
    if shell:
        shell.register_magic_function(tikz, magic_kind="cell", magic_name="tikz")
