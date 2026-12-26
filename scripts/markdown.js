// 每篇文章和页面另外发布一份 markdown，地址是页面地址后面加 index.md：
//
//   /2025/6/21/Flow/          ->  /2025/6/21/Flow/index.md
//   /wiki/numeric/linear/     ->  /wiki/numeric/linear/index.md
//
// 给读网页的程序（AI agent）用。HTML 里的公式是 SVG，公式多的文章页面有一两 MB，
// 抓取工具转成文字时常常只取到前半篇；markdown 只有几十 KB，公式是 TeX 源码。
//
// 内容是 source 里的文件原样，带 front matter。notebook 文章（.ipynb）是摊平后的 markdown
// （pandoc/ipynb2md.js）：代码 cell 换成输出和代码块，图写成 /figures/ 下的地址，plotly 图是 .plotly.json。
//
// 页面上的入口由主题加，都用这里注册的 markdown_url()：
//   <head> 里的 <link rel="alternate" type="text/markdown">        layout/_partial/head.ejs
//   正文开头一行视觉上隐藏的链接                                   layout/_partial/main/article/markdown_link.ejs

// 页面的 markdown 发布在哪里；不是从 markdown 渲染出来的页面（归档、标签页这些）返回 null
function markdownPath(page) {
  if (!page || !page.raw || !/\.(md|markdown|ipynb)$/.test(page.source || "")) return null;
  // 文章的 path 是 2025/6/21/Flow/，页面的是 wiki/numeric/linear/index.html（scripts/page-path.js）
  return page.path.replace(/index\.html$/, "").replace(/\/?$/, "/") + "index.md";
}

hexo.extend.generator.register("markdown", (locals) => {
  // scripts/hidden.js 把隐藏文章从 posts 里拿掉了，它们的页面照常生成，markdown 也一样
  const pages = [...locals.posts.toArray(), ...locals.hidden_posts.toArray(), ...locals.pages.toArray()];
  return pages
    .map((page) => ({ path: markdownPath(page), data: page.raw }))
    .filter((route) => route.path);
});

// 完整网址，没有 markdown 的页面返回空字符串
hexo.extend.helper.register("markdown_url", function (page) {
  const file = markdownPath(page);
  return file ? this.full_url_for(file) : "";
});
