-- 检查：正文里漏出来的裸 TeX 命令。
--
-- pandoc 会把公式外面的 \command 当成"原始 TeX"，转网页时静默丢掉。
-- 最常见的原因是公式漏了一个 $，后半句的命令就这样消失了。这里把它们报出来。
-- 只报警，不改内容。PDF 输出时裸 TeX 是有效的，不检查。

if not FORMAT:match('html') then return {} end

local function report(el)
  if el.format ~= 'tex' and el.format ~= 'latex' then return nil end
  if el.text:find('\\begin{tikzpicture}', 1, true) then return nil end -- 交给 tikz.lua
  local text = el.text:gsub('%s+', ' ')
  if #text > 60 then text = text:sub(1, 60) .. '…' end
  pandoc.log.warn('正文里有裸 TeX，网页上不会显示：' .. text)
end

return { { RawInline = report, RawBlock = report } }
