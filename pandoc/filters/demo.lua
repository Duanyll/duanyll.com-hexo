-- 示例：一段 markdown 既显示写法，也显示渲染出来的效果。写文档用，见 source/about/markdown.md。
--
--   ```{.markdown .demo}
--   ::: tip
--   正文
--   :::
--   ```
--
-- 输出：先是这段源码的代码块，紧跟着是把它当成 markdown 渲染出来的内容。
-- 两者来自同一段文字，文档里的写法和效果就不会对不上。
--
-- 渲染出来的内容和直接写在正文里的一样，后面的 filter 都会处理它，所以这个 filter 排在最前面。
-- 示例里面有代码块时，外层的围栏要比里面的长（里面三个反引号，外面就用四个）。
-- PDF 输出也一样：先代码，后效果。

-- 要和 pandoc/defaults.yaml 里的 from 一致
local format = 'markdown+autolink_bare_uris'

function CodeBlock(el)
  if not el.classes:includes('demo') then return nil end
  el.classes = el.classes:filter(function(class) return class ~= 'demo' end)
  local blocks = pandoc.List({ el })
  blocks:extend(pandoc.read(el.text, format).blocks)
  return blocks
end
