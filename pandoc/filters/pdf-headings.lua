-- 只在出 PDF 时用：文章正文从二级标题写起（一级标题留给网页上的文章标题），
-- 到了 LaTeX 里会少一层 \section。正文里没有一级标题时，把所有标题提一级。

function Pandoc(doc)
  local has_top_level = false
  doc:walk({
    Header = function(el)
      if el.level == 1 then has_top_level = true end
    end,
  })
  if has_top_level then return nil end

  return doc:walk({
    Header = function(el)
      el.level = el.level - 1
      return el
    end,
  })
end
