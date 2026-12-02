-- 代码块：统一语言名字，让所有代码块输出同一种结构。
--
-- pandoc 只给它认识的语言输出带行结构的高亮代码，不认识的输出一个光秃秃的 <pre>。
-- 这里把常见的别名换成 pandoc 的名字，其余不认识的和没写语言的都交给 default
-- （不着色，但结构一样），主题就只需要处理一种结构：
--
--   <div class="sourceCode" data-lang="sh"><pre class="sourceCode bash"><code>
--     <span id="cb1-1">一行</span> ...
--
-- data-lang 是文章里写的原名，主题拿它显示右上角的语言标签。PDF 不处理。

if not FORMAT:match('html') then return {} end

local aliases = {
  sh = 'bash',
  shell = 'bash',
  js = 'javascript',
  ts = 'typescript',
  py = 'python',
  csharp = 'cs',
  ps1 = 'powershell',
  bat = 'dosbat',
  jsonc = 'json',
  conf = 'ini',
  yml = 'yaml',
  tex = 'latex',
}

-- pandoc 认不认识这个语言：拿一个一行的代码块试着转一次，看有没有高亮结构
local known = {}
local function is_known(lang)
  if known[lang] == nil then
    local probe = pandoc.Pandoc({ pandoc.CodeBlock('x', pandoc.Attr('', { lang })) })
    local html = pandoc.write(probe, 'html', PANDOC_WRITER_OPTIONS)
    known[lang] = html:find('sourceCode', 1, true) ~= nil
  end
  return known[lang]
end

function CodeBlock(el)
  local lang = el.classes[1]
  if lang then
    el.attributes['data-lang'] = lang
    lang = aliases[lang] or lang
  end
  if not lang or not is_known(lang) then lang = 'default' end
  el.classes = { lang }
  return el
end
