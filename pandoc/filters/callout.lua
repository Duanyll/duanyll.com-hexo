-- 提示框和折叠。
--
--   ::: tip                      提示框，类型 note / tip / warning / danger
--   **可选的标题**               第一段整段是粗体就当标题
--
--   正文
--   :::
--
--   ::: fold                     折叠，默认收起；fold-open 默认展开
--   标题                         第一段是标题
--
--   正文
--   :::
--
--   ::: {.fold .warning}         折叠加颜色
--
-- 网页输出：
--   <div class="callout tip"><div class="callout-title">标题</div>正文</div>
--   <details class="fold warning" open><summary>标题</summary><div class="fold-body">正文</div></details>
-- PDF 输出：tcolorbox，样式 callout-类型 定义在 pandoc/preamble.tex。

local types = { 'note', 'tip', 'warning', 'danger' }
local is_html = FORMAT:match('html') ~= nil
local is_latex = FORMAT:match('latex') ~= nil

-- 把一小段行内内容单独转成 LaTeX，用在 tcolorbox 的 title= 里
local function to_latex(inlines)
  return pandoc.write(pandoc.Pandoc({ pandoc.Plain(inlines) }), 'latex')
end

-- LaTeX 的浮动体（带图注的图）不能放进盒子里，换成原地居中的图加 \captionof
local function unfloat(blocks)
  return blocks:walk({
    Figure = function(figure)
      local caption = pandoc.utils.blocks_to_inlines(figure.caption.long)
      local out = pandoc.Blocks({ pandoc.RawBlock('latex', '\\begin{center}') })
      out:extend(figure.content)
      if #caption > 0 then
        out:insert(pandoc.RawBlock('latex', '\\captionof{figure}{' .. to_latex(caption) .. '}'))
      end
      out:insert(pandoc.RawBlock('latex', '\\end{center}'))
      return out
    end,
  })
end

local function tcolorbox(kind, title, body)
  local options = 'callout-' .. kind
  if title then options = options .. ', title={' .. to_latex(title) .. '}' end
  local blocks = pandoc.Blocks({ pandoc.RawBlock('latex', '\\begin{tcolorbox}[' .. options .. ']') })
  blocks:extend(unfloat(body))
  blocks:insert(pandoc.RawBlock('latex', '\\end{tcolorbox}'))
  return blocks
end

function Div(el)
  local kind = nil
  for _, name in ipairs(types) do
    if el.classes:includes(name) then kind = name end
  end
  local open = el.classes:includes('fold-open')
  local fold = open or el.classes:includes('fold')
  if not kind and not fold then return nil end
  if not is_html and not is_latex then return nil end

  local body = el.content:clone()

  if fold then
    -- 第一段是标题
    local title = { pandoc.Str('展开') }
    local first = body[1]
    if first and (first.t == 'Para' or first.t == 'Plain') then
      title = first.content
      body:remove(1)
    end
    if is_latex then return tcolorbox(kind or 'note', title, body) end

    local class = 'fold' .. (kind and (' ' .. kind) or '')
    local blocks = pandoc.Blocks({
      pandoc.RawBlock('html', '<details class="' .. class .. '"' .. (open and ' open' or '') .. '><summary>'),
      pandoc.Plain(title),
      pandoc.RawBlock('html', '</summary><div class="fold-body">'),
    })
    blocks:extend(body)
    blocks:insert(pandoc.RawBlock('html', '</div></details>'))
    return blocks
  end

  -- 提示框：第一段只有一个粗体时当标题
  local title = nil
  local first = body[1]
  if first and first.t == 'Para' and #first.content == 1 and first.content[1].t == 'Strong' then
    title = first.content[1].content
    body:remove(1)
  end
  if is_latex then return tcolorbox(kind, title, body) end

  if title then
    body:insert(1, pandoc.Div({ pandoc.Plain(title) }, pandoc.Attr('', { 'callout-title' })))
  end
  return pandoc.Div(body, pandoc.Attr(el.identifier, { 'callout', kind }))
end
