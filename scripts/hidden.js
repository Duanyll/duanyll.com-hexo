/**
 * 隐藏文章。front-matter 里写了 hidden: true 的文章照常生成页面，知道地址就能打开，
 * 但不出现在首页、归档、分类、标签、搜索、RSS 和站点地图里，页面上带 noindex。
 *
 * 做法：
 *   1. 从 site.posts 里去掉隐藏文章。各个生成器和模板都从 site.posts 出列表，自然看不到它们；
 *   2. post 生成器另外再跑一遍隐藏文章，它们的页面才生成得出来；
 *   3. 标签和分类只数看得见的文章。Hexo 自己的 tag.length 直接数关联表，隐藏文章也算在里面，
 *      于是只有隐藏文章的标签进了标签云，标签页却是空的、没有生成，点过去是 404。
 *
 * noindex 由主题在 layout/_partial/head.ejs 里按 page.hidden 加。
 */

'use strict';

// 1. Hexo 原来的取法（管草稿和定时发布）留着，在它后面再过滤一遍
const published = hexo.locals.getters.posts;
hexo.locals.set('posts', () => published().filter(post => !post.hidden));
hexo.locals.set('hidden_posts', () => published().filter(post => post.hidden));

// 2.
const generatePosts = hexo.extend.generator.get('post');
hexo.extend.generator.register('post', async function(locals) {
  const visible = await generatePosts.call(this, locals);
  const hidden = await generatePosts.call(this, Object.assign({}, locals, { posts: locals.hidden_posts }));
  // 隐藏文章不接上一篇、下一篇，免得顺着翻出别的隐藏文章
  for (const route of hidden) {
    if (route.data && typeof route.data === 'object') {
      route.data.prev = null;
      route.data.next = null;
    }
  }
  return visible.concat(hidden);
});

// 3. tag.posts、category.posts 本来就是从 site.posts 里找的，照它数
for (const name of ['Tag', 'Category']) {
  hexo.model(name).schema.virtual('length').get(function() {
    return this.posts.length;
  });
}
