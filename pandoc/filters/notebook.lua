-- notebook 文章里折叠的代码。pandoc/ipynb2md.js 把 code cell 的代码放在它的输出后面，写成
--
--   ```{.python .cell-code}
--   fig = px.line(...)
--   ```
--
-- 网页输出：一个很淡的“显示代码”按钮，点开是普通的代码块（结构见 code.lua）
--   <details class="cell-code">
--     <summary><span>显示代码</span><span>隐藏代码</span></summary>
--     代码块
--   </details>
-- 两个 <span> 由主题的 CSS 按开合状态显示其中一个。
--
-- PDF 输出：不出现。

function CodeBlock(el)
  if not el.classes:includes('cell-code') then return nil end
  if not FORMAT:match('html') then return {} end

  el.classes = el.classes:filter(function(class) return class ~= 'cell-code' end)
  return {
    pandoc.RawBlock('html', '<details class="cell-code"><summary><span>显示代码</span><span>隐藏代码</span></summary>'),
    el,
    pandoc.RawBlock('html', '</details>'),
  }
end
