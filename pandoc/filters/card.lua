-- 卡片链接：独占一段的链接变成卡片。
--
--   https://github.com/duanyll/open-gpu-kernel-modules     裸网址，标题由浏览器取回
--
--   [自定义标题](https://example.com){.card}               自己写标题
--
-- 网页输出：
--   <a class="link-card" href="网址" data-autofill="title">
--     <span class="card-site"><span class="card-icon"></span><span class="card-url">网址</span></span>
--     <span class="card-title">标题</span>
--     <span class="card-desc"></span>
--   </a>
-- 图标、简介和没写的标题由主题的 js/plugins/linkcard.js 填进去。
-- PDF 输出保持普通链接。

if not FORMAT:match('html') then return {} end

local function Para(el)
  if #el.content ~= 1 then return nil end
  local link = el.content[1]
  if link.t ~= 'Link' then return nil end

  local is_bare = link.classes:includes('uri')
  if not is_bare and not link.classes:includes('card') then return nil end

  local span = function(class, content)
    return pandoc.Span(content, pandoc.Attr('', { class }))
  end
  local content = {
    span('card-site', { span('card-icon', {}), span('card-url', { pandoc.Str(link.target) }) }),
    span('card-title', link.content),
    span('card-desc', {}),
  }
  local attr = pandoc.Attr(link.identifier, { 'link-card' }, {
    ['data-autofill'] = is_bare and 'title' or nil,
  })
  return pandoc.Plain({ pandoc.Link(content, link.target, link.title, attr) })
end

return { {
  traverse = 'topdown',
  Para = Para,
  -- 脚注里只写一个网址的不算，返回 false 表示不再往里走
  Note = function(el)
    return el, false
  end,
} }
