-- 站内链接：把指向仓库里其他文章（.md 或 notebook 文章 .ipynb）的链接改写成发布后的地址。
--
--   [文字](./2023-7-12-Python-CMake.md#标题)   ->  /2023/7/12/Python-CMake/#标题
--   [文字](/source/wiki/pve/disk.md)           ->  /wiki/pve/disk/
--   [文字](./2026-12-3-Distill-Layout.ipynb)   ->  /2026/12/3/Distill-Layout/
--   [文字](./client#b1)                        ->  /wiki/nfs-logs/client/#b1
--
-- 页面地址都以斜杠结尾（scripts/page-path.js），没有扩展名的路径补上斜杠，
-- 免得点过去先被 GitHub Pages 301 一次。
--
-- 相对路径要知道当前文件在哪，由元数据 source-path 给出（相对 source/ 的路径）。
-- 给了元数据 site-url 时（出 PDF 用），结果再拼成完整网址。
--
-- 顺带撤销一种误判的自动链接，见下面 Link 里的说明。

local source_dir = ''
local site_url = ''

-- 把 a/b/../c/./d 这样的路径化简
local function normalize(path)
  local parts = {}
  for part in path:gmatch('[^/]+') do
    if part == '..' then
      table.remove(parts)
    elseif part ~= '.' then
      table.insert(parts, part)
    end
  end
  return '/' .. table.concat(parts, '/')
end

local function rewrite(url)
  if url:find(':', 1, true) then return nil end -- 带协议的外链
  local first = url:sub(1, 1)
  if first ~= '.' and first ~= '/' then return nil end

  local file, anchor = url:match('^([^#]*)#?(.*)$')
  if first == '.' then
    file = normalize('/source/' .. source_dir .. '/' .. file)
  end
  -- 文章：文件名 年-月-日-标题.md 对应永久链接 /年/月/日/标题/
  if file:find('^/source/_posts/') then
    local year, month, day, title = file:match('([^/-]+)-([^/-]+)-([^/-]+)-([^/]*)$')
    if year then
      file = '/' .. year .. '/' .. month:gsub('^0+', '') .. '/' .. day:gsub('^0+', '') .. '/' .. title
    end
  end
  file = file:gsub('^/source', ''):gsub('%.md$', '/'):gsub('%.ipynb$', '/')
  if file:find('^/') and not file:find('/$') and not file:find('%.[^/]*$') then
    file = file .. '/'
  end
  if anchor ~= '' then file = file .. '#' .. anchor end
  if file:sub(1, 1) == '/' then file = site_url .. file end
  return file
end

local function Link(el)
  -- pandoc 会把"与@某人合作"这样的句子认成邮箱地址并加上链接。
  -- 地址里有中文的不是邮箱，还原成普通文字。
  if el.classes:includes('email') and el.target:find('[\128-\255]') then
    return el.content
  end

  local target = rewrite(el.target)
  if target then
    el.target = target
    return el
  end
end

function Pandoc(doc)
  local source_path = doc.meta['source-path']
  if source_path then
    source_dir = pandoc.utils.stringify(source_path):match('^(.*)/[^/]*$') or ''
  end
  if doc.meta['site-url'] then
    site_url = pandoc.utils.stringify(doc.meta['site-url']):gsub('/$', '')
  end
  return doc:walk({ Link = Link })
end
