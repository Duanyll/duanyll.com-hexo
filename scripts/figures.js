// notebook 文章里的图：摊平 notebook 时（pandoc/ipynb2md.js）每张图存成 .cache/plot/ 里的一个文件，
// 这里把页面用到的那些发布到 /figures/ 下。
//
// 文件名是内容哈希，图一变地址就变，所以可以让 CDN 和浏览器长期缓存。

const fs = require("fs");
const path = require("path");

const cacheDir = path.join(hexo.base_dir, ".cache", "plot");
const reference = /\/figures\/([0-9a-f]{40}\.[a-z.]+)/g;

hexo.extend.generator.register("figures", () => {
  const used = new Set();
  // 直接读数据库而不是用传进来的 locals：scripts/hidden.js 会把 hidden 的文章从 locals 里拿掉
  const pages = [...hexo.model("Post").toArray(), ...hexo.model("Page").toArray()];
  for (const page of pages) {
    for (const match of (page.content || "").matchAll(reference)) used.add(match[1]);
  }

  const routes = [];
  for (const name of used) {
    const file = path.join(cacheDir, name);
    if (!fs.existsSync(file)) {
      // 文章的渲染结果还在 db.json 里，.cache 却被删了
      hexo.log.warn(`图 ${name} 不在缓存里，运行 hexo clean 后重新构建`);
      continue;
    }
    routes.push({ path: `figures/${name}`, data: () => fs.createReadStream(file) });
  }
  return routes;
});
