// plotly 图表。站点仓库的 pandoc/filters/plot.lua 输出
//
//   <div class="plot" data-src="/figures/哈希.plotly.json"></div>
//
// 这里在图快滚动到视口时取回数据，加载 plotly.js，把图画出来。
//
// 图的版式（图例的位置、边距、线宽）和浅色的色板是画图时定的，随数据一起来
// （站点仓库的 python/blogfig，写在图的 layout.template 里）。这里只换掉跟页面有关的东西：
// 字体、背景透明、文字和网格的颜色跟着页面，深色模式下换一套色板，切换时重画。
// 图的宽度跟着容器，高度由 CSS 决定（css/_layouts/components/plot.styl）。
// 随宽度换版式的图（下面的 variantsOf）按容器的宽度挑一种版式，高度用这种版式自己的。

(() => {
  const config = stellar.plugins.plot;

  // 深色模式的色板，和图自带的浅色色板按位置一一对应：
  //   colorway    区分类别，按顺序取
  //   sequential  表示数值大小：单一色相，接近 0 的一端向背景色靠拢，所以深色模式下是从深到浅
  //   diverging   表示正负：冷暖两端，中间是中性灰
  // 两套色板都对着站点的背景色检查过色觉障碍下相邻颜色的区分度。
  const darkPalette = {
    colorway: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
    sequential: ['#0e3d7e', '#1757ac', '#2370cd', '#338ced', '#6aabf1', '#9dc8f7', '#cce3fd'],
    diverging: ['#84b9f3', '#338ced', '#1b4f8f', '#383838', '#8f2f30', '#eb6263', '#f6a5a5'],
  };

  // 图自带的浅色色板
  function lightPalette(own) {
    const scales = own.colorscale || {};
    const colors = (stops) => (stops || []).map((stop) => stop[1]);
    return {
      colorway: own.colorway || [],
      sequential: colors(scales.sequential),
      diverging: colors(scales.diverging),
    };
  }

  // plotly express 会把色板里的颜色直接写进每条线、每组点的数据里，模板管不到。
  // 深色模式下把整张图里出现的浅色色板的颜色，逐个换成深色色板里同一位置的颜色，其他颜色不动。
  function recolor(value, swap) {
    if (typeof value === 'string') return swap.get(value.toLowerCase()) || value;
    if (Array.isArray(value)) return value.map((item) => recolor(item, swap));
    if (value && typeof value === 'object') {
      const result = {};
      for (const key of Object.keys(value)) result[key] = recolor(value[key], swap);
      return result;
    }
    return value;
  }

  // 把 over 盖到 base 上：对象逐层合并，其他的值（数组、字符串、数字）整个替换
  function merge(base, over) {
    const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (!plain(base) || !plain(over)) return over;
    const result = { ...base };
    for (const key of Object.keys(over)) result[key] = merge(base[key], over[key]);
    return result;
  }

  const isDark = () => document.documentElement.classList.contains('global-darkmode');
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  // 颜色列表 -> plotly 的色阶 [[0, 颜色], ..., [1, 颜色]]。图没带色板时是 undefined，plotly 用它自己的默认值
  const scale = (colors) => (colors.length > 1 ? colors.map((color, i) => [i / (colors.length - 1), color]) : undefined);

  // 跟页面有关的样式，盖在图自带的模板上
  function pageStyle(palette) {
    const ink = cssVar('--text-p1');
    const ink2 = cssVar('--text-p2');
    const grid = cssVar('--block-border');
    const rule = cssVar('--text-meta');
    const card = cssVar('--card');
    const family = getComputedStyle(document.body).fontFamily;
    const clear = 'rgba(0,0,0,0)';

    const lines = { gridcolor: grid, linecolor: rule, zerolinecolor: rule, tickcolor: rule };
    const sequential = scale(palette.sequential);

    return {
      layout: {
        font: { family, color: ink2 },
        title: { font: { color: ink } },
        paper_bgcolor: clear,
        plot_bgcolor: clear,
        colorway: palette.colorway.length ? palette.colorway : undefined,
        colorscale: { sequential, sequentialminus: sequential, diverging: scale(palette.diverging) },
        xaxis: lines,
        yaxis: lines,
        scene: { xaxis: lines, yaxis: lines, zaxis: lines },
        legend: { bgcolor: clear },
        hoverlabel: { bgcolor: card, bordercolor: grid, font: { family, color: ink } },
        modebar: { bgcolor: clear, color: rule, activecolor: ink2 },
        annotationdefaults: { font: { color: ink2 }, arrowcolor: rule },
        // 动画的播放按钮和滑块
        updatemenudefaults: { bgcolor: card, bordercolor: grid, font: { color: ink2 } },
        sliderdefaults: { bgcolor: card, bordercolor: rule, activebgcolor: grid, tickcolor: rule, font: { color: ink2 } },
      },
      // 每种图的默认值；平行坐标的线不走 coloraxis，色阶要单独给
      data: {
        parcoords: { line: { colorscale: sequential } },
      },
    };
  }

  // 触屏上拖动留给页面滚动：不框选缩放，工具栏也不显示（没有悬停，它会一直盖在图上）
  const touch = window.matchMedia('(pointer: coarse)').matches;

  const options = {
    responsive: true,
    displaylogo: false,
    displayModeBar: touch ? false : 'hover',
    modeBarButtonsToRemove: ['select2d', 'lasso2d', 'autoScale2d'],
  };

  // plotly.js 有几兆，第一张图要画时才开始加载
  let plotly = null;
  const loadPlotly = () => plotly || (plotly = stellar.loadScript(config.plotly));

  const figures = new Map(); // 元素 -> 取回来的图
  const drawn = new Map(); // 元素 -> 画的是第几种版式

  // 随容器宽度换版式的图（站点仓库的 python/blogfig/responsive.py）：layout.meta.blogfig.variants
  // 从宽到窄列出每种版式适用的最小宽度，第一种就是图本身，其余的带着自己的 layout 和每条 trace 要改的字段。
  const variantsOf = (figure) => figure.layout?.meta?.blogfig?.variants;

  function variantIndex(figure, width) {
    const variants = variantsOf(figure);
    if (!variants) return 0;
    const index = variants.findIndex((variant) => width >= variant.min);
    return index < 0 ? variants.length - 1 : index;
  }

  function pick(figure, index) {
    const variants = variantsOf(figure);
    if (!variants) return figure;
    const layout = { ...figure.layout };
    delete layout.meta;
    if (index === 0) return { ...figure, layout };
    const variant = variants[index];
    const data = figure.data.map((trace, i) => {
      const result = { ...trace, ...variant.traces[i] };
      for (const key of Object.keys(result)) if (result[key] === null) delete result[key];
      return result;
    });
    return { ...figure, data, layout: { ...variant.layout, template: layout.template } };
  }

  function draw(el) {
    let figure = figures.get(el);
    const index = variantIndex(figure, el.clientWidth);
    drawn.set(el, index);
    const own = (figure.layout || {}).template || {};
    let palette = lightPalette(own.layout || {});
    if (isDark()) {
      const swap = new Map();
      for (const key of Object.keys(darkPalette)) {
        // 个数对不上说明这张图没用本站的色板，这一组就不换
        if (palette[key].length !== darkPalette[key].length) continue;
        palette[key].forEach((color, i) => swap.set(color.toLowerCase(), darkPalette[key][i]));
        palette[key] = darkPalette[key];
      }
      figure = recolor(figure, swap);
    }
    const responsive = Boolean(variantsOf(figure));
    figure = pick(figure, index);

    const style = pageStyle(palette);
    const template = { layout: merge(own.layout || {}, style.layout), data: { ...own.data } };
    // 模板里每种图的默认值是只有一项的数组
    for (const type of Object.keys(style.data)) {
      template.data[type] = [merge((template.data[type] || [])[0] || {}, style.data[type])];
    }

    const layout = { ...figure.layout, template, autosize: true };
    // 换版式的图，高度用这种版式自己的
    if (responsive && layout.height) el.style.height = `${layout.height}px`;
    delete layout.width;
    delete layout.height;
    if (touch) layout.dragmode = false;
    return Plotly.newPlot(el, { data: figure.data, layout, frames: figure.frames, config: options });
  }

  async function load(el) {
    try {
      const [figure] = await Promise.all([
        fetch(el.dataset.src).then((response) => {
          if (!response.ok) throw new Error(`${response.status} ${el.dataset.src}`);
          return response.json();
        }),
        loadPlotly(),
      ]);
      figures.set(el, figure);
      await draw(el);
      if (variantsOf(figure)) resizer.observe(el);
    } catch (error) {
      console.error(error);
      el.classList.add('failed');
      el.textContent = '图表加载失败';
    }
  }

  // 换版式的图：容器的宽度跨过断点时重画。宽度没跨断点时 plotly 自己跟着容器缩放
  const resizer = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (variantIndex(figures.get(target), target.clientWidth) !== drawn.get(target)) draw(target);
    }
  });

  // 提前一屏开始画
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      load(entry.target);
    }
  }, { rootMargin: '100% 0px' });
  document.querySelectorAll('.plot[data-src]').forEach((el) => observer.observe(el));

  // 深色模式的开关改的是 <html> 的 class，变了就把已经画出来的图重画一遍
  let dark = isDark();
  new MutationObserver(() => {
    if (isDark() === dark) return;
    dark = isDark();
    for (const el of figures.keys()) draw(el);
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
})();
