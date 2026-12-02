-- 检查：两种写错了也不会报错、只会在页面上悄悄出问题的情况。只报警，不改内容。
--
-- 1. 正文里漏出来的裸 TeX 命令。pandoc 会把公式外面的 \command 当成"原始 TeX"，
--    转网页时静默丢掉。最常见的原因是公式漏了一个 $，后半句的命令就这样消失了。
--    PDF 输出时裸 TeX 是有效的，不检查。
-- 2. 没被识别的 :::。开头的 ::: 前面没有空行，或者结尾的 ::: 被并进了列表项，
--    都会让 ::: 变成普通文字留在正文里。

local checks = {}

function checks.Str(el)
  if el.text:sub(1, 3) == ':::' then
    pandoc.log.warn('正文里有没被识别的 :::，检查它前面是否缺空行、是否被缩进进了列表')
  end
end

if FORMAT:match('html') then
  local function raw_tex(el)
    if el.format ~= 'tex' and el.format ~= 'latex' then return nil end
    if el.text:find('\\begin{tikzpicture}', 1, true) then return nil end -- 交给 tikz.lua
    local text = el.text:gsub('%s+', ' ')
    if #text > 60 then text = text:sub(1, 60) .. '…' end
    pandoc.log.warn('正文里有裸 TeX，网页上不会显示：' .. text)
  end
  checks.RawInline = raw_tex
  checks.RawBlock = raw_tex
end

return { checks }
