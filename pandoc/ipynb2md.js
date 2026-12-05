// 把一篇 notebook 文章摊平成 markdown，之后它和 .md 文章走同一条路（pandoc/defaults.yaml）。
// Hexo（scripts/notebook.js）和 PDF（utils/make-pdf.js）都在读文件时调用这里。想看摊平的结果：
//
//   node pandoc/ipynb2md.js source/_posts/tech/某篇文章.ipynb
//
// 规则：
//
//   markdown cell、raw cell   原样拼接。第一个 cell 写 front matter（--- 包起来的 YAML）。
//                             cell 之间只是换行，所以 ::: 围栏可以在一个 cell 里打开，隔几个 cell 再关上。
//
//   code cell                 换成它的输出，后面跟一个折叠起来的代码块。没有输出的 cell 不出现在文章里。
//                             只读 notebook 里存着的输出，不运行代码：改完要运行并保存。
//
// code cell 开头可以用 #| 注释说明输出怎么排：
//
//   #| caption: 三次训练的验证损失。      图注，可以写行内的 markdown
//   #|   写不下就缩进两格接着写。
//   #| layout: l-page                     版式类，见 pandoc/filters/layout.lua
//   #| height: 360                        图的高度（像素），只对 plotly 图有效；不写就用图自己的 layout.height。
//                                       随宽度换版式的图（blogfig.responsive）不要写，每种版式用自己的 layout.height
//   #| code: show                         代码怎么办：fold 折叠（有输出时默认）、show 直接显示、hide 不显示
//
// 输出的种类：
//
//   plotly 图       存成 .cache/plot/哈希.plotly.json，写成 ![](地址)，由 pandoc/filters/plot.lua 接手
//   图片            存成 .cache/plot/哈希.png（或 jpg、svg），写成普通的图片
//   其他            text/markdown 和 text/html 原样放进文章，纯文本和 print 的内容放进代码块
//
// 图注和版式落在这个 cell 的第一张图上，所以一个 cell 画一张图。
//
// TikZ 图写在 %%tikz 开头的 cell 里，选项的记号换成 TeX 的注释 %|：
//
//   %%tikz
//   %| caption: 模型的结构。
//   %| layout: l-page
//   %| min-scale: 0.5                     窄屏上最多缩到原大的多少，再窄就横向滚动；不写是 0.75
//   \begin{tikzpicture} ... \end{tikzpicture}
//
// 它不取输出，而是把源码当成 markdown 里的 ```{=latex} 块，交给 pandoc/filters/tikz.lua 渲染。
// caption、layout、code 在这里处理；min-scale 留在块的开头，由 tikz.lua 处理（.md 文章里也是这么写）。
// notebook 里看到的预览来自 python/blogfig/tikz.py，走的也是 tikz.lua。源码默认不显示（code: hide）。
// 在 VS Code 里把这个 cell 的语言改成 LaTeX（cell 右下角），高亮和检查就按 LaTeX 来：
// %%tikz 和 %| 对 LaTeX 都是注释。VS Code 把这个选择存在 cell 的 metadata.vscode.languageId 里。
//
// cell 运行出错，或者写了图注却没有图（没运行就保存了），文章里会留一个 <div class="cell-error">，
// CI 检查这个标记。

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PLOTLY = "application/vnd.plotly.v1+json";
const IMAGES = { "image/svg+xml": "svg", "image/png": "png", "image/jpeg": "jpg" };
// 能写的选项，按记号分：Python cell 用 #|，TikZ cell 用 %|
const OPTIONS = {
  "#|": ["caption", "layout", "height", "code"],
  "%|": ["caption", "layout", "min-scale", "code"],
};

// notebook 里的文本有时是一个字符串，有时是按行拆开的数组
const join = (text) => (Array.isArray(text) ? text.join("") : text || "");

// 围栏代码块；围栏比内容里最长的一串反引号还长一个
function fence(text, info = "") {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${info}\n${text.replace(/\n+$/, "")}\n${ticks}`;
}

// 把 cell 开头的选项注释拆出来。mark 是记号：Python 里是 #|，TikZ 里是 %|
function splitOptions(source, mark, warn) {
  const lines = source.split("\n");
  const options = {};
  let last = null;
  let count = 0;
  for (const line of lines) {
    if (!line.startsWith(mark)) break;
    count++;
    const rest = line.slice(mark.length);
    const option = rest.match(/^\s?([a-z-]+):\s*(.*)$/);
    const more = rest.match(/^\s{2,}(.*)$/);
    if (option && OPTIONS[mark].includes(option[1])) {
      last = option[1];
      options[last] = option[2].trim();
    } else if (more && last) {
      options[last] += "\n" + more[1].trim();
    } else {
      warn(`看不懂这一行选项（可用的有 ${OPTIONS[mark].join("、")}）：${line}`);
    }
  }
  return { options, code: lines.slice(count).join("\n").trim() };
}

/**
 * @param {string} notebook  .ipynb 文件的内容
 * @param {object} settings
 * @param {string} settings.assetDir  取出来的图存在哪个目录
 * @param {(name: string) => string} settings.assetRef  markdown 里怎么引用存下来的文件
 * @param {(message: string) => void} settings.warn
 * @returns {string} markdown
 */
function flatten(notebook, { assetDir, assetRef, warn }) {
  const { cells = [], metadata = {} } = JSON.parse(notebook);
  const language = (metadata.language_info || {}).name || "python";

  // 存一个文件，名字是内容的哈希，返回 markdown 里引用它的地址
  function save(content, extension) {
    const name = crypto.createHash("sha1").update(content).digest("hex") + "." + extension;
    const file = path.join(assetDir, name);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(assetDir, { recursive: true });
      fs.writeFileSync(file, content);
    }
    return assetRef(name);
  }

  const error = (message) => `::: cell-error\n${fence(message)}\n:::`;

  function codeCell(cell) {
    const { options, code } = splitOptions(join(cell.source), "#|", warn);
    const classes = (options.layout || "").split(/\s+/).filter(Boolean);
    const blocks = [];
    let hasFigure = false;

    // 一张图：第一张带上图注和版式
    function figure(ref, height) {
      const first = !hasFigure;
      hasFigure = true;
      const size = height ? `height=${height}` : "";
      if (!first) return `![](${ref})` + (size ? `{${size}}` : "");
      if (options.caption) {
        // 最后一段是图注，见 pandoc/filters/layout.lua 的 ::: figure
        const attributes = [".figure", ...classes.map((name) => "." + name)].join(" ");
        const image = `![](${ref})` + (size ? `{${size}}` : "");
        return `::: {${attributes}}\n${image}\n\n${options.caption}\n:::`;
      }
      const attributes = [...classes.map((name) => "." + name), size].filter(Boolean).join(" ");
      return `![](${ref})` + (attributes ? `{${attributes}}` : "");
    }

    let printed = "";
    const flushPrinted = () => {
      if (printed.trim()) blocks.push(fence(printed));
      printed = "";
    };

    for (const output of cell.outputs || []) {
      if (output.output_type === "stream") {
        if (output.name !== "stderr") printed += join(output.text);
        continue;
      }
      flushPrinted();
      if (output.output_type === "error") {
        warn(`有一个 cell 运行出错：${output.ename}: ${output.evalue}`);
        blocks.push(error(`${output.ename}: ${output.evalue}`));
        continue;
      }
      const data = output.data || {};
      const image = Object.keys(IMAGES).find((type) => data[type]);
      if (data[PLOTLY]) {
        const plot = data[PLOTLY];
        const height = options.height || (plot.layout || {}).height;
        blocks.push(figure(save(JSON.stringify(plot), "plotly.json"), height));
      } else if (image) {
        const content = image === "image/svg+xml" ? join(data[image]) : Buffer.from(join(data[image]), "base64");
        blocks.push(figure(save(content, IMAGES[image])));
      } else if (data["text/markdown"]) {
        blocks.push(join(data["text/markdown"]));
      } else if (data["text/html"]) {
        blocks.push(fence(join(data["text/html"]), "{=html}"));
      } else if (data["text/plain"]) {
        blocks.push(fence(join(data["text/plain"])));
      }
    }
    flushPrinted();

    if (!hasFigure && (options.caption || options.layout || options.height)) {
      warn(`有一个 cell 写了图注或版式，但没有图的输出：${code.split("\n")[0]}`);
      blocks.push(error("这个 cell 没有图的输出。运行它，保存 notebook 后重新构建。"));
    }

    const mode = options.code || (blocks.length > 0 ? "fold" : "hide");
    if (!["fold", "show", "hide"].includes(mode)) warn(`code 选项只能是 fold、show 或 hide：${mode}`);
    // 直接显示的代码在输出前面，和 notebook 里一样；折叠的放在输出后面，按钮跟在图的下方
    if (mode === "show" && code) blocks.unshift(fence(code, language));
    if (mode === "fold" && code) blocks.push(fence(code, `{.${language} .cell-code}`));
    return blocks.join("\n\n");
  }

  // %%tikz：源码变成 ```{=latex} 块，图注和版式用 ::: 围栏包在外面
  function tikzCell(source) {
    const { options, code } = splitOptions(source.replace(/^%%tikz.*\n?/, ""), "%|", warn);
    const classes = (options.layout || "").split(/\s+/).filter(Boolean);
    // min-scale 是给 tikz.lua 的，放回块的开头
    const scale = options["min-scale"];
    let picture = fence(scale ? `%| min-scale: ${scale}\n${code}` : code, "{=latex}");
    if (options.caption) {
      const attributes = [".figure", ...classes.map((name) => "." + name)].join(" ");
      picture = `::: {${attributes}}\n${picture}\n\n${options.caption}\n:::`;
    } else if (classes.length > 0) {
      picture = `::: {${classes.map((name) => "." + name).join(" ")}}\n${picture}\n:::`;
    }
    const mode = options.code || "hide";
    if (mode === "show") return fence(code, "latex") + "\n\n" + picture;
    if (mode === "fold") return picture + "\n\n" + fence(code, "{.latex .cell-code}");
    return picture;
  }

  function cellToMarkdown(cell) {
    const source = join(cell.source);
    if (cell.cell_type !== "code") return source.trim();
    return source.startsWith("%%tikz") ? tikzCell(source) : codeCell(cell);
  }

  return (
    cells
      .map(cellToMarkdown)
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

module.exports = { flatten };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error("用法：node pandoc/ipynb2md.js 文章.ipynb");
    process.exit(1);
  }
  process.stdout.write(
    flatten(fs.readFileSync(file, "utf8"), {
      assetDir: path.join(__dirname, "..", ".cache", "plot"),
      assetRef: (name) => `/figures/${name}`,
      warn: (message) => console.error(message),
    })
  );
}
