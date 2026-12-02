-- 图片：网页里让浏览器自己懒加载。
--
--   ![图注](url)     有图注，pandoc 输出 <figure><img><figcaption>
--   ![](url)         没图注，输出 <p><img></p>
--
-- 这两种结构都是 pandoc 原生的，这里只加一个属性。PDF 不处理。

if not FORMAT:match('html') then return {} end

function Image(el)
  el.attributes.loading = 'lazy'
  return el
end
