-- 版式：让一块内容比正文宽，或者放进右侧空白。
--
--   ![图注](a.png){.l-page}         写在图片上
--
--   ::: l-page                      包住任意内容（表格、代码、TikZ、gallery……）
--   ...
--   :::
--
--   ::: {.figure .l-page}           给任意内容加图注：最后一段是图注
--   ...
--
--   图注
--   :::
--
-- 版式类，样式在主题的 css/_layouts/components/wide.styl：
--   l-body-outset    比正文略宽
--   l-page           正文加上右侧空白
--   l-page-outset    比 l-page 再宽一点
--   l-screen         横跨整个视口
--   l-screen-inset   横跨整个视口，两侧留边
--   l-gutter         放进右侧空白（旁注、小图），窗口窄时回到正文里
--
-- 网页输出：类名落在文章最外层的块上，<figure class="l-page"> 或 <div class="l-page">。
-- PDF 输出：版式类没有效果；::: figure 是带图注的浮动体。

-- 把图片上 l- 开头的类拿下来，返回 (拿下来的类, 去掉这些类的块)；没有就返回 nil
local function take_layout(block)
  local found = pandoc.List({})
  local stripped = block:walk({
    Image = function(image)
      image.classes = image.classes:filter(function(class)
        if class:match('^l%-') then
          found:insert(class)
          return false
        end
        return true
      end)
      return image
    end,
  })
  if #found == 0 then return nil end
  return found, stripped
end

local function is_lone_image(el)
  return (el.t == 'Para' or el.t == 'Plain') and #el.content == 1 and el.content[1].t == 'Image'
end

-- ![图注](a.png){.l-page}：类名从 <img> 挪到 <figure>
function Figure(el)
  if #el.content ~= 1 or not is_lone_image(el.content[1]) then return nil end
  local found, stripped = take_layout(el)
  if not found then return nil end
  stripped.classes:extend(found)
  return stripped
end

-- ![](a.png){.l-page}：没有图注就没有 <figure>，包一层 <div>
function Para(el)
  if not is_lone_image(el) then return nil end
  local found, stripped = take_layout(el)
  if not found then return nil end
  return pandoc.Div({ stripped }, pandoc.Attr('', found))
end

-- ::: figure
function Div(el)
  if not el.classes:includes('figure') then return nil end

  local content = el.content:clone()
  local caption = {}
  local last = content[#content]
  if #content > 1 and last.t == 'Para' then
    caption = { pandoc.Plain(last.content) }
    content:remove(#content)
  end
  -- 里面只有一张图片时不要多一层 <p>，和 ![图注](url) 的输出一样
  if #content == 1 and is_lone_image(content[1]) then
    content[1] = pandoc.Plain(content[1].content)
  end

  local classes = el.classes:filter(function(class) return class ~= 'figure' end)
  return pandoc.Figure(content, { long = caption }, pandoc.Attr(el.identifier, classes, el.attributes))
end
