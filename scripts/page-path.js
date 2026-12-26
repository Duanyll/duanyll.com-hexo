// 页面的地址统一以斜杠结尾：source/wiki/numeric/linear.md 发布成 wiki/numeric/linear/index.html，
// 页面上的链接、sitemap 里写的都是 /wiki/numeric/linear/。
//
// Hexo 默认把它发布成 wiki/numeric/linear.html，链接写成 /wiki/numeric/linear（pretty_urls 去掉了 .html）。
// GitHub Pages 收到不带斜杠的请求会 301 到带斜杠的地址，而 Cloudflare 回源走的是 http，
// 跳转的目标就成了 http://，浏览器还要再跳回 https。
//
// 做法是页面存进数据库之前改它的 path，生成、链接、sitemap 读到的都是改过的。
// Hexo 新建页面用 insert，文件改了以后用 replaceById，两个都要换。
// （warehouse 的 pre('save') 钩子改不了：它在钩子运行之前就把数据复制存下了。）
// 文章不用管，它们的地址由 _config.yml 的 permalink 决定，本来就以斜杠结尾。

function fix(data) {
  if (typeof data.path === "string" && data.path.endsWith(".html") && !/(^|\/)index\.html$/.test(data.path)) {
    data.path = data.path.slice(0, -".html".length) + "/index.html";
  }
  return data;
}

const Page = hexo.model("Page");
const { insert, replaceById } = Page;
Page.insert = function (data, callback) {
  return insert.call(this, Array.isArray(data) ? data.map(fix) : fix(data), callback);
};
Page.replaceById = function (id, data, callback) {
  return replaceById.call(this, id, fix(data), callback);
};
