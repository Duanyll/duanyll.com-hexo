-- TikZ 图。
--
--   ```{=latex}
--   \begin{tikzpicture}
--   ...
--   \end{tikzpicture}
--   ```
--
-- 需要的宏包和 tikz 库写在 front matter 的 header-includes 里。
--
-- 网页输出：调 pandoc/tikz2svg.js 渲染成 SVG，直接嵌进页面：
--   <figure class="tikz mathjax_ignore"><svg>...</svg></figure>
-- 结果按内容哈希缓存在 .cache/tikz/，没改过的图不会重新渲染。
-- PDF 输出：交给 LaTeX 自己编译，居中，太宽的缩到版心宽。

local function is_tikz(el)
  return (el.format == 'latex' or el.format == 'tex')
    and el.text:find('\\begin{tikzpicture}', 1, true) ~= nil
end

if FORMAT:match('latex') then
  return { {
    RawBlock = function(el)
      if not is_tikz(el) then return nil end
      -- 比版心宽的图等比缩到版心宽，其余保持原大
      return pandoc.RawBlock('latex', '\\begin{center}\n'
        .. '\\resizebox{\\ifdim\\width>\\linewidth\\linewidth\\else\\width\\fi}{!}{%\n'
        .. el.text .. '%\n}\n\\end{center}')
    end,
  } }
end

if not FORMAT:match('html') then return {} end

local here = pandoc.path.directory(PANDOC_SCRIPT_FILE)
local script = pandoc.path.join({ here, '..', 'tikz2svg.js' })
local cache_dir = pandoc.path.join({ here, '..', '..', '.cache', 'tikz' })

-- SVG 里的文字用 Computer Modern 的网页字体，第一张图前面带上样式表
local font_css = '<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/node-tikzjax@1.0.5/css/fonts.css">'

local function read_file(path)
  local file = io.open(path, 'rb')
  if not file then return nil end
  local content = file:read('a')
  file:close()
  return content
end

-- header-includes 可能是 -M 传进来的字符串，也可能是 pandoc 从 front matter 解析出的原始 TeX
local function raw_text(value)
  local kind = pandoc.utils.type(value)
  if kind == 'string' then return value end
  local parts = {}
  local collect = function(el) table.insert(parts, el.text) end
  if kind == 'Blocks' or kind == 'Inlines' then
    value:walk({ RawBlock = collect, RawInline = collect })
  elseif kind == 'List' then
    for _, item in ipairs(value) do table.insert(parts, raw_text(item)) end
  end
  return table.concat(parts, '\n')
end

local function render(tex)
  local key = pandoc.utils.sha1((read_file(script) or '') .. tex)
  local cache_file = pandoc.path.join({ cache_dir, key .. '.svg' })
  local svg = read_file(cache_file)
  if svg then return svg end

  local ok, result = pcall(pandoc.pipe, 'node', { script }, tex)
  if not ok then return nil end

  pandoc.system.make_directory(cache_dir, true)
  local file = assert(io.open(cache_file, 'wb'))
  file:write(result)
  file:close()
  return result
end

function Pandoc(doc)
  local preamble = raw_text(doc.meta['header-includes'])
  local first = true

  return doc:walk({
    RawBlock = function(el)
      if not is_tikz(el) then return nil end

      local svg = render(preamble .. '\n\\begin{document}\n' .. el.text .. '\n\\end{document}\n')
      if not svg then
        pandoc.log.warn('TikZ 图渲染失败，页面上显示成源码：' .. el.text:sub(1, 60):gsub('%s+', ' '))
        return pandoc.CodeBlock(el.text, pandoc.Attr('', { 'latex' }))
      end

      -- mathjax_ignore：图里的文字不是公式源码，别让 MathJax 进去找 $
      local html = '<figure class="tikz mathjax_ignore">' .. svg .. '</figure>'
      if first then
        html = font_css .. html
        first = false
      end
      return pandoc.RawBlock('html', html)
    end,
  })
end
