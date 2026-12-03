-- plotly 图表：图片的地址是一份 plotly 图的数据（.plotly.json），换成交互式的图。
--
-- 这种图片不是手写的，来自 notebook 文章：pandoc/ipynb2md.js 把 code cell 输出的 plotly 图存成文件，写成
--
--   ![](/figures/哈希.plotly.json){height=360}
--
-- 网页输出：
--   <div class="plot" data-src="/figures/哈希.plotly.json" style="height:360px"></div>
-- 主题的 js/plugins/plot.js 在浏览器里把它画出来。不写 height 就用主题 CSS 里的默认高度。
--
-- PDF 输出：用 python/blogfig/export.py 把图导出成一页 PDF 插进去（要先 uv sync，本机要有 Chrome）。
-- 导出的宽度按版式类取网页上的宽度，图的比例就和网页上差不多。导出失败时只留一句“见网页版”。

local is_html = FORMAT:match('html') ~= nil
local is_latex = FORMAT:match('latex') ~= nil
if not is_html and not is_latex then return {} end

local root = pandoc.path.join({ pandoc.path.directory(PANDOC_SCRIPT_FILE), '..', '..' })

-- 各种版式在 1440 宽的窗口里的宽度（像素），通栏的按 l-page 算
local default_width = 688
local widths = {
  ['l-body-outset'] = 752,
  ['l-page'] = 944,
  ['l-page-outset'] = 944,
  ['l-screen'] = 944,
  ['l-screen-inset'] = 944,
  ['l-gutter'] = 232,
}

local function width_of(classes)
  for _, class in ipairs(classes) do
    if widths[class] then return widths[class] end
  end
  return default_width
end

local function exists(path)
  local file = io.open(path, 'rb')
  if file then file:close() end
  return file ~= nil
end

-- 这一段是不是只有一张 plotly 图；是就返回那张图片
local function plot_image(el)
  if not el or (el.t ~= 'Para' and el.t ~= 'Plain') or #el.content ~= 1 then return nil end
  local image = el.content[1]
  if image.t ~= 'Image' or not image.src:match('%.plotly%.json$') then return nil end
  return image
end

-- PDF：图片的地址是本地的文件，导出的 PDF 存在它旁边
local function export(image, width)
  local height = image.attributes.height or '420'
  local pdf = image.src:gsub('%.plotly%.json$', '') .. '-' .. width .. 'x' .. height .. '.pdf'
  if not exists(pdf) then
    local ok, message = pcall(
      pandoc.pipe,
      'uv',
      { 'run', '--quiet', '--project', root, 'python', '-m', 'blogfig.export', image.src, pdf, tostring(width), height },
      ''
    )
    if not ok or not exists(pdf) then
      pandoc.log.warn('图表导出 PDF 失败，PDF 里只留一句“见网页版”：' .. tostring(message))
      return pandoc.Para({ pandoc.Emph({ pandoc.Str('（交互式图表，见网页版）') }) })
    end
  end
  return pandoc.Para({ pandoc.Image({}, pdf) })
end

local function render(image, classes)
  if is_latex then return export(image, width_of(classes)) end
  local attributes = { ['data-src'] = image.src }
  local height = image.attributes.height
  if height then attributes.style = 'height:' .. height .. 'px' end
  return pandoc.Div({}, pandoc.Attr(image.identifier, { 'plot' }, attributes))
end

-- 图在 <figure> 或者版式的 <div> 里面时（layout.lua 已经把版式类挪到了外面这一层），
-- 从外面这一层读版式
local function inside(el)
  if #el.content ~= 1 then return nil end
  local image = plot_image(el.content[1])
  if not image then return nil end
  el.content = { render(image, el.classes) }
  return el, false
end

local function alone(el)
  local image = plot_image(el)
  if image then return render(image, {}) end
end

return { { traverse = 'topdown', Figure = inside, Div = inside, Para = alone, Plain = alone } }
