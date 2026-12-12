-- 多图并排。
--
--   ::: gallery
--   ![](a.png)
--   ![](b.png)
--   :::
--
-- 网页输出：<div class="gallery"><div class="gallery-track"><img ...><img ...></div></div>，
-- 横向排开，放不下时左右滑动。滚动的是里面那层，翻页按钮由主题的 js 加在外面那层上。
-- PDF 输出：几张图等宽排成一行。

local is_html = FORMAT:match('html') ~= nil
local is_latex = FORMAT:match('latex') ~= nil

function Div(el)
  if not el.classes:includes('gallery') then return nil end
  if not is_html and not is_latex then return nil end

  -- 不管里面怎么分段，只把图片挑出来
  local images = pandoc.Inlines({})
  el:walk({
    Image = function(image)
      images:insert(image)
    end,
  })
  if #images == 0 then return nil end

  if is_latex then
    local width = string.format('%d%%', math.floor(96 / #images))
    local row = pandoc.Inlines({})
    for _, image in ipairs(images) do
      image.attributes.width = width
      row:insert(image)
      row:insert(pandoc.RawInline('latex', '\\hfill '))
    end
    row:remove(#row)
    return {
      pandoc.RawBlock('latex', '\\begin{center}'),
      pandoc.Plain(row),
      pandoc.RawBlock('latex', '\\end{center}'),
    }
  end

  -- 其他的类留着，比如 ::: {.gallery .l-page}
  local track = pandoc.Div({ pandoc.Plain(images) }, pandoc.Attr('', { 'gallery-track' }))
  return pandoc.Div({ track }, pandoc.Attr(el.identifier, el.classes))
end
