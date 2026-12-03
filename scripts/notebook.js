// notebook 文章：source 里的 .ipynb 和 .md 一样是一篇文章（或一个页面）。
//
// Hexo 读到 .ipynb 时，这里先把它摊平成 markdown（规则见 pandoc/ipynb2md.js），
// 所以 front matter 的解析、渲染（scripts/pandoc.js）、搜索索引看到的都是普通的 markdown 文章。
// 摊平时取出来的图存在 .cache/plot/，由 scripts/figures.js 发布。
//
// Hexo 没有提供“读文件之前先转换”的扩展点，这里换掉的是 source 目录的文件对象的 read 方法。

const path = require("path");
const { flatten } = require("../pandoc/ipynb2md");

const File = hexo.source.File;
const read = File.prototype.read;

File.prototype.read = function (options) {
  const content = read.call(this, options);
  if (!this.source.endsWith(".ipynb")) return content;
  return content.then((text) =>
    flatten(String(text), {
      assetDir: path.join(hexo.base_dir, ".cache", "plot"),
      assetRef: (name) => `/figures/${name}`,
      warn: (message) => hexo.log.warn(`${this.path}：${message}`),
    })
  );
};
