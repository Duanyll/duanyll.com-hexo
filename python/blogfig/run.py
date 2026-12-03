"""从头运行 notebook，把输出存回文件里，效果和在 VS Code 里“全部运行”再保存一样：

    uv run python -m blogfig.run source/_posts/tech/某篇文章.ipynb

代码在 notebook 所在的目录里运行。不记录运行时间，所以结果没变时文件也不变。
"""

import os
import sys

import nbformat
from nbclient import NotebookClient


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    for path in sys.argv[1:]:
        notebook = nbformat.read(path, as_version=4)
        folder = os.path.dirname(os.path.abspath(path))
        # kernel 继承这里的环境变量；%%tikz 靠它找到 notebook，读 front matter 里的导言区
        os.environ["BLOGFIG_NOTEBOOK"] = os.path.abspath(path)
        client = NotebookClient(notebook, timeout=600, record_timing=False, resources={"metadata": {"path": folder}})
        client.execute()
        nbformat.write(notebook, path)
        print(f"已运行并保存：{path}")


if __name__ == "__main__":
    main()
