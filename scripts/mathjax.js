// 公式：构建时用 MathJax 把正文里的公式转成 SVG，页面上不需要任何公式脚本。
//
// pandoc 把公式输出成 \(...\) 和 \[...\]，这里对每篇文章渲染完的 HTML 整体处理一遍，
// 编号（tags）和 \label / \ref 由 MathJax 在一篇文章内解决。
//
// 配置在 _config.yml 的 mathjax 一节，样式在主题的 css/_common/mathjax.styl。

const { mathjax } = require("mathjax-full/js/mathjax.js");
const { TeX } = require("mathjax-full/js/input/tex.js");
const { SVG } = require("mathjax-full/js/output/svg.js");
const { LiteAdaptor } = require("mathjax-full/js/adaptors/liteAdaptor.js");
const { RegisterHTMLHandler } = require("mathjax-full/js/handlers/html.js");
const { AllPackages } = require("mathjax-full/js/input/tex/AllPackages.js");

const config = Object.assign(
  {
    tags: "none", // 公式编号：none / ams（只给 equation、align 这类环境）/ all（每条行间公式）
    single_dollars: true, // 正文里 pandoc 没认出来的 $...$ 也当公式
    cjk_width: 0.9, // 公式里汉字的宽度，单位 em
    normal_width: 0.6, // 其他未知字符的宽度
    extension_options: {}, // 传给 TeX 输入的其他选项，比如 macros

    // 字形怎么存：
    //   none    每个公式里直接写出字形的路径。HTML 大，浏览器处理最快。
    //   global  每个字形在文章开头的一个隐藏 <svg> 里定义一次，公式里用 <use> 引用。
    //           HTML 小六成，但浏览器要给每个 <use> 建一份副本，解析反而更慢。
    // 2026-12 在 Flow 一文（371 条公式）上用 Chrome、CPU 降速 6 倍实测：
    //   none    HTML 2.2 MB，解析到 DOM 就绪 410 ms
    //   global  HTML 0.85 MB，解析到 DOM 就绪 544 ms
    // 首次绘制和滚动两者没有差别。经过 CDN 的 zstd 压缩后传输体积只差一成左右，
    // 所以默认用 none。
    font_cache: "none",
  },
  hexo.config.mathjax
);

const adaptor = new LiteAdaptor({
  fontSize: 16,
  cjkCharWidth: config.cjk_width,
  unknownCharWidth: config.normal_width,
});
RegisterHTMLHandler(adaptor);

function typeset(content) {
  // 每篇文章用新的实例，编号和字形表都从头开始
  const tex = new TeX({
    packages: AllPackages,
    tags: config.tags,
    inlineMath: config.single_dollars ? { "[+]": [["$", "$"]] } : {},
    ...config.extension_options,
  });
  const svg = new SVG({ fontCache: config.font_cache });
  const html = mathjax.document(content, { InputJax: tex, OutputJax: svg });
  html.render();

  // 没有公式的文章原样返回
  if (Array.from(html.math).length === 0) return content;

  // 每条公式里在 SVG 前面放一份 TeX 源码，行内的写成 $...$，行间的写成 $$...$$。
  // 它在页面上看不见（主题的 css/_common/mathjax.styl），但复制正文时会跟着出来，
  // 只取文字的程序（抓网页的 AI agent、屏幕阅读器）也读得到公式。SVG 标上 aria-hidden，屏幕阅读器只读 TeX。
  // 放在前面而不是后面：带编号的行间公式 SVG 宽 100%，放在后面会伸出容器 1px，每条都冒出滚动条
  for (const math of html.math) {
    const tex = math.display ? `$$${math.math.trim()}$$` : `$${math.math.trim()}$`;
    const svg = adaptor.firstChild(math.typesetRoot);
    adaptor.setAttribute(svg, "aria-hidden", "true");
    adaptor.insert(adaptor.node("span", { class: "mjx-tex" }, [adaptor.text(tex)]), svg);
  }

  // font_cache 为 global 时 MathJax 把字形表放在最后。挪到最前面，
  // 这样页面还没下载完时，已经到达的公式就能画出来
  const body = adaptor.body(html.document);
  const glyphs = adaptor.elementById(body, SVG.FONTCACHEID);
  if (glyphs) adaptor.insert(glyphs, adaptor.firstChild(body));

  return adaptor.innerHTML(body);
}

// 优先级 5：排在 Hexo 自带的外链和摘要处理之前
hexo.extend.filter.register(
  "after_post_render",
  (data) => {
    data.content = typeset(data.content);
    return data;
  },
  5
);
