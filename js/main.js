console.log('\n' + '%c Stellar v' + stellar.version + ' %c\n' + stellar.github + '\n', 'color:#e8fafe;background:#03c7fa;padding:8px;border-radius:4px', 'margin-top:8px');
// utils
const util = {

  // https://github.com/jerryc127/hexo-theme-butterfly
  diffDate: (d, more = false) => {
    const dateNow = new Date()
    const datePost = new Date(d)
    const dateDiff = dateNow.getTime() - datePost.getTime()
    const minute = 1000 * 60
    const hour = minute * 60
    const day = hour * 24
    const month = day * 30

    let result
    if (more) {
      const monthCount = dateDiff / month
      const dayCount = dateDiff / day
      const hourCount = dateDiff / hour
      const minuteCount = dateDiff / minute

      if (monthCount > 12) {
        result = null
      } else if (monthCount >= 1) {
        result = parseInt(monthCount) + ' ' + stellar.config.date_suffix.month
      } else if (dayCount >= 1) {
        result = parseInt(dayCount) + ' ' + stellar.config.date_suffix.day
      } else if (hourCount >= 1) {
        result = parseInt(hourCount) + ' ' + stellar.config.date_suffix.hour
      } else if (minuteCount >= 1) {
        result = parseInt(minuteCount) + ' ' + stellar.config.date_suffix.min
      } else {
        result = stellar.config.date_suffix.just
      }
    } else {
      result = parseInt(dateDiff / day)
    }
    return result
  },

  // 把一段文字放进剪贴板，msg 是成功之后弹出的提示
  copyText: async (text, msg) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      // 没有剪贴板权限（比如不是 https）时退回老办法
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    if (msg && msg.length > 0) {
      hud.toast(msg);
    }
  },

  // GitHub 仓库的信息，name 是 owner/repo。取过的存在 sessionStorage 里，
  // 同一个会话不重复请求：没登录的 API 每小时只能调 60 次
  ghRepo: (name) => {
    const key = 'ghrepo:' + name;
    try {
      const hit = sessionStorage.getItem(key);
      if (hit) return Promise.resolve(JSON.parse(hit));
    } catch (error) { }
    return fetch(stellar.config.ghapi + '/repos/' + name)
      .then((response) => {
        if (!response.ok) throw new Error('github ' + response.status);
        return response.json();
      })
      .then((data) => {
        const repo = {
          name: data.full_name,
          description: data.description,
          stars: data.stargazers_count,
          forks: data.forks_count,
          language: data.language,
          license: data.license && data.license.spdx_id != 'NOASSERTION' ? data.license.spdx_id : null,
        };
        try {
          sessionStorage.setItem(key, JSON.stringify(repo));
        } catch (error) { }
        return repo;
      });
  },

  // 1234 -> 1.2k
  compact: (n) => {
    if (n < 1000) return String(n);
    return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k';
  },
}

const hud = {
  toast: (msg, duration) => {
    duration = isNaN(duration) ? 2000 : duration;
    var el = document.createElement('div');
    el.classList.add('toast');
    el.innerHTML = msg;
    document.body.appendChild(el);
    setTimeout(function () {
      var d = 0.5;
      el.style.webkitTransition = '-webkit-transform ' + d + 's ease-in, opacity ' + d + 's ease-in';
      el.style.opacity = '0';
      setTimeout(function () { document.body.removeChild(el) }, d * 1000);
    }, duration);
  },

}

// defines

const l_body = document.querySelector('.l_body');

const sidebar = {
  toggle: () => {
    if (l_body) {
      l_body.classList.add('mobile');
      l_body.classList.toggle("sidebar");
    }
  }
}

const init = {
  // 目录跟着页面滚动。结构和各个类的含义见 css/_layouts/widgets/toc_common.styl
  toc: () => {
    const widget = document.querySelector('#data-toc');
    const tree = widget && widget.querySelector('.doc-tree.active');
    if (!tree) return;

    // 目录里的每一项，和它指向的标题
    const entries = [];
    tree.querySelectorAll('a.toc-link').forEach(link => {
      const href = link.getAttribute('href') || '';
      if (!href.startsWith('#')) return;
      let id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch (error) { }
      const heading = document.getElementById(id);
      if (!heading) return;
      entries.push({ link, heading, item: link.parentElement, parent: null });
    });
    if (entries.length == 0) return;
    const byItem = new Map(entries.map(entry => [entry.item, entry]));
    for (const entry of entries) {
      const upper = entry.item.parentElement.closest('.toc-item');
      entry.parent = (upper && byItem.get(upper)) || null;
    }

    const bar = document.createElement('div');
    bar.className = 'toc-indicator';
    tree.appendChild(bar);

    const scroller = document.querySelector('.l_left .widgets');
    const offset = 96; // 标题滚到离视口顶部这么近，就算开始读这一节
    let current = -1; // 正在读的一节
    let range = null; // 竖条盖住的范围：[第一项, 最后一项]

    // 上级没展开的项在目录里看不到，用最上面那个没展开的上级代表它
    const shown = (entry) => {
      if (tree.classList.contains('expand')) return entry;
      let result = entry;
      for (let upper = entry.parent; upper; upper = upper.parent) {
        if (!upper.item.classList.contains('open')) result = upper;
      }
      return result;
    };

    const place = () => {
      if (!range) {
        bar.classList.remove('show');
        return;
      }
      const base = tree.getBoundingClientRect();
      const first = shown(entries[range[0]]).link.getBoundingClientRect();
      const last = shown(entries[range[1]]).link.getBoundingClientRect();
      bar.style.transform = 'translateY(' + (first.top - base.top) + 'px)';
      bar.style.height = Math.max(last.bottom - first.top, 0) + 'px';
      bar.classList.add('show');
    };

    // 侧栏自己能滚动，目录长的时候让正在读的那一项留在看得到的地方
    const reveal = () => {
      if (!scroller || current < 0 || scroller.matches(':hover')) return;
      const box = scroller.getBoundingClientRect();
      const rect = shown(entries[current]).link.getBoundingClientRect();
      if (rect.top < box.top + 64) {
        scroller.scrollBy({ top: rect.top - box.top - 64, behavior: 'smooth' });
      } else if (rect.bottom > box.bottom - 160) {
        scroller.scrollBy({ top: rect.bottom - box.bottom + 160, behavior: 'smooth' });
      }
    };

    // 子目录展开、收起有动画，这段时间里每一项的位置都在变，竖条每帧跟一次
    let followUntil = 0;
    let following = false;
    const follow = () => {
      followUntil = performance.now() + 400;
      if (following) return;
      following = true;
      const step = (now) => {
        place();
        if (now < followUntil) {
          requestAnimationFrame(step);
        } else {
          following = false;
          reveal();
        }
      };
      requestAnimationFrame(step);
    };

    const update = () => {
      let passed = -1; // 最后一个滚过视口顶部的标题
      let visible = -1; // 最后一个还没滚到视口下面去的标题
      const bottom = window.innerHeight - 24;
      for (let i = 0; i < entries.length; i++) {
        const top = entries[i].heading.getBoundingClientRect().top;
        if (top <= offset) passed = i;
        if (top < bottom) visible = i;
      }
      const start = Math.max(passed, 0);
      const next = visible < 0 ? null : [start, visible];
      const changed = passed !== current || (next || []).join() !== (range || []).join();
      if (!changed) return;
      current = passed;
      range = next;

      const open = new Set();
      for (let entry = entries[current]; entry; entry = entry.parent) {
        open.add(entry.item);
      }
      entries.forEach((entry, i) => {
        entry.link.classList.toggle('active', i === current);
        entry.link.classList.toggle('in-view', range != null && i >= range[0] && i <= range[1]);
        entry.item.classList.toggle('open', open.has(entry.item));
      });
      follow();
    };

    let queued = false;
    const request = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        update();
      });
    };
    window.addEventListener('scroll', request, { passive: true });
    window.addEventListener('resize', () => {
      request();
      follow();
    });
    // 鼠标移到目录上时全部展开
    tree.addEventListener('mouseenter', () => {
      tree.classList.add('expand');
      follow();
    });
    tree.addEventListener('mouseleave', () => {
      tree.classList.remove('expand');
      follow();
    });
    update();
  },
  // 手机上点了目录里的链接之后，把侧栏收起来
  sidebar: () => {
    document.querySelectorAll('#data-toc a.toc-link').forEach(link => {
      link.addEventListener('click', () => {
        if (l_body) l_body.classList.remove('sidebar');
      });
    });
  },
  // 吸顶的两处（列表页的分栏、侧栏的搜索框）平时是透明的，让页面顶部的色晕透过来，
  // 真的吸住了、下面有内容滚过时才垫上底色。这里负责加上对应的类
  sticky: () => {
    const nav = document.querySelector('.nav-wrap');
    if (nav) {
      let last = '';
      const check = () => {
        nav.classList.toggle('stuck', window.scrollY > 0 && nav.getBoundingClientRect().top <= 0.5);
        // 分栏后面的毛玻璃要垫上和周围一样的颜色，所以算一下页面顶部的色晕在这个位置还剩几成。
        // 色晕是 css/_layouts/wash.styl 里的两层：一层从上到下的渐变，一层左右漂的光团（位置不定，取一半）
        const y = window.scrollY / Math.max(window.innerHeight, 480);
        const linear = Math.max(0, 1 - y / 0.85);
        const blob = Math.max(0, 1 - (y + 0.1) / 0.9 / 0.7);
        const left = (linear + (1 - linear) * blob * 0.5).toFixed(3);
        if (left !== last) nav.style.setProperty('--nav-wash', last = left);
      };
      window.addEventListener('scroll', check, { passive: true });
      check();
    }
    const widgets = document.querySelector('.l_left .widgets');
    if (widgets) {
      const check = () => widgets.classList.toggle('scrolled', widgets.scrollTop > 0);
      widgets.addEventListener('scroll', check, { passive: true });
      check();
    }
  },
  // 列表页：鼠标移到哪张卡片（归档页是哪一行）上，页面顶部的色晕就慢慢变成那篇文章的颜色。见 css/_layouts/wash.styl
  wash: () => {
    // 吸顶的分栏照着色晕的颜色垫底，要跟着一起变
    const tinted = document.querySelectorAll('.wash, .nav-wrap');
    const cards = document.querySelectorAll('.post-list .post-card.accent-scope, .archive-posts a.accent-scope');
    if (tinted.length == 0 || cards.length == 0 || !window.matchMedia('(hover: hover)').matches) return;
    let timer = null;
    cards.forEach(card => {
      card.addEventListener('pointerenter', () => {
        clearTimeout(timer);
        const color = getComputedStyle(card).getPropertyValue('--wash');
        tinted.forEach(el => el.style.setProperty('--wash', color));
      });
      card.addEventListener('pointerleave', () => {
        // 从一张卡片移到另一张时不要先变回去
        timer = setTimeout(() => tinted.forEach(el => el.style.removeProperty('--wash')), 200);
      });
    });
  },
  // 文章末尾的版权卡片：复制链接、二维码、仓库的 star 数。结构见 layout/_partial/main/article/article_footer.ejs
  share: () => {
    document.querySelectorAll('[data-copy]').forEach(el => {
      el.addEventListener('click', () => util.copyText(el.dataset.copy, el.dataset.toast));
    });
    document.querySelectorAll('.copyright-card [data-qr]').forEach(button => {
      button.addEventListener('click', () => {
        const box = button.closest('.copyright-card').querySelector('.cc-qr');
        const img = box.querySelector('img');
        // 二维码是第三方服务生成的图片，点了才加载
        if (!img.getAttribute('src')) img.src = img.dataset.src;
        box.hidden = !box.hidden;
      });
    });
    const star = document.querySelector('.cc-star');
    const repo = star && star.href.match(/^https:\/\/github\.com\/([^/]+\/[^/#?]+)/);
    if (repo) {
      util.ghRepo(repo[1])
        .then((info) => {
          star.querySelector('.count').textContent = util.compact(info.stars);
        })
        .catch(() => { });
    }
  },
  // 通栏内容（.l-screen，见 css/_layouts/components/wide.styl）滚动经过侧栏时，
  // 让被碰到的那几块侧栏淡出，过去之后再回来。
  wide: () => {
    const side = document.querySelector('.l_left');
    const bands = document.querySelectorAll('article.md-text > .l-screen, article.md-text > .l-screen-inset');
    if (!side || bands.length == 0) return;
    const blocks = side.querySelectorAll(':scope > :not(.widgets), :scope > .widgets > *');
    const widgets = side.querySelector('.widgets');
    const margin = 16; // 还差这么多像素碰到就开始让
    const mobile = window.matchMedia('(max-width: 667px)');

    const update = () => {
      const sideRect = side.getBoundingClientRect();
      const clip = widgets ? widgets.getBoundingClientRect() : sideRect;
      // 视口里和侧栏在水平方向上有重叠的通栏内容。手机上侧栏是抽屉，不处理
      const rects = mobile.matches ? [] : [...bands]
        .map(el => el.getBoundingClientRect())
        .filter(r => r.bottom > 0 && r.top < window.innerHeight && r.left < sideRect.right && r.right > sideRect.left);
      for (const block of blocks) {
        const r = block.getBoundingClientRect();
        // 小组件区自己能滚动，滚出去的部分不算
        const inWidgets = block.parentElement === widgets;
        const top = inWidgets ? Math.max(r.top, clip.top) : r.top;
        const bottom = inWidgets ? Math.min(r.bottom, clip.bottom) : r.bottom;
        const hit = bottom > top && rects.some(band => band.top < bottom + margin && band.bottom > top - margin);
        block.classList.toggle('yield', hit);
      }
    };

    let queued = false;
    const request = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        update();
      });
    };
    window.addEventListener('scroll', request, { passive: true });
    window.addEventListener('resize', request);
    update();
  },
  // 多图并排（.gallery > .gallery-track，见 css/_layouts/components/figure.styl）一行放不下时可以左右滑动。
  // 在 .gallery 上标出两边还有没有内容（.can-prev / .can-next），样式据此画渐隐；再加上两个翻页按钮。
  gallery: () => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    document.querySelectorAll('.md-text .gallery').forEach(gallery => {
      const track = gallery.querySelector(':scope > .gallery-track');
      if (!track) return;

      const addButton = (name, label, path, direction) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `gallery-nav ${name}`;
        button.setAttribute('aria-label', label);
        button.innerHTML = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
        button.addEventListener('click', () => {
          // 一次翻大半屏，留一点上一屏的内容好接上
          track.scrollBy({ left: direction * track.clientWidth * 0.8, behavior: reduced.matches ? 'auto' : 'smooth' });
        });
        gallery.appendChild(button);
      };
      addButton('prev', '向左滚动', 'm15 18-6-6 6-6', -1);
      addButton('next', '向右滚动', 'm9 18 6-6-6-6', 1);

      const update = () => {
        // scrollLeft 带小数，另外两个是取整过的，留 2px 的余量
        const max = track.scrollWidth - track.clientWidth;
        gallery.classList.toggle('can-prev', track.scrollLeft > 2);
        gallery.classList.toggle('can-next', track.scrollLeft < max - 2);
      };
      track.addEventListener('scroll', update, { passive: true });
      // 窗口宽度变了、图片加载出来了，内容的宽度都会变。开始观察时也会先回调一次
      const observer = new ResizeObserver(update);
      observer.observe(track);
      const images = [...track.querySelectorAll('img')];
      images.forEach(img => observer.observe(img));

      // 吸附（.snap）等图片都加载完再开。图片没加载时宽度是 0，几张图挤在这一行中间，
      // Firefox 会吸附到中间那张上，图片加载出来以后跟着它滚过去，这一行就不是从第一张图开始了
      const settle = () => {
        if (images.every(img => img.complete)) track.classList.add('snap');
      };
      images.forEach(img => {
        img.addEventListener('load', settle);
        img.addEventListener('error', settle);
      });
      settle();
    });
  },
  relativeDate: (selector) => {
    selector.forEach(item => {
      const $this = item
      const timeVal = $this.getAttribute('datetime')
      let relativeValue = util.diffDate(timeVal, true)
      if (relativeValue) {
        $this.innerText = relativeValue
      }
    })
  },
  /**
   * Tabs tag listener (without twitter bootstrap).
   */
  registerTabsTag: function () {
    // Binding `nav-tabs` & `tab-content` by real time permalink changing.
    document.querySelectorAll('.tabs .nav-tabs .tab').forEach(element => {
      element.addEventListener('click', event => {
        event.preventDefault();
        // Prevent selected tab to select again.
        if (element.classList.contains('active')) return;
        // Add & Remove active class on `nav-tabs` & `tab-content`.
        [...element.parentNode.children].forEach(target => {
          target.classList.toggle('active', target === element);
        });
        // https://stackoverflow.com/questions/20306204/using-queryselector-with-ids-that-are-numbers
        const tActive = document.getElementById(element.querySelector('a').getAttribute('href').replace('#', ''));
        [...tActive.parentNode.children].forEach(target => {
          target.classList.toggle('active', target === tActive);
        });
        // Trigger event
        tActive.dispatchEvent(new Event('tabs:click', {
          bubbles: true
        }));
      });
    });

    window.dispatchEvent(new Event('tabs:register'));
  },

}


// init
init.toc()
init.sidebar()
init.sticky()
init.wash()
init.share()
init.wide()
init.gallery()
init.relativeDate(document.querySelectorAll('#post-meta time'))
init.registerTabsTag()

// scrollreveal
if (stellar.plugins.scrollreveal) {
  stellar.loadScript(stellar.plugins.scrollreveal.js).then(function () {
    ScrollReveal().reveal("body .reveal", {
      distance: stellar.plugins.scrollreveal.distance,
      duration: stellar.plugins.scrollreveal.duration,
      interval: stellar.plugins.scrollreveal.interval,
      scale: stellar.plugins.scrollreveal.scale,
      easing: "ease-out"
    });
  })
}

// lazyload
if (stellar.plugins.lazyload) {
  stellar.loadScript(stellar.plugins.lazyload.js, { defer: true })
  // https://www.npmjs.com/package/vanilla-lazyload
  // Set the options globally
  // to make LazyLoad self-initialize
  window.lazyLoadOptions = {
    elements_selector: ".lazy",
  };
  // Listen to the initialization event
  // and get the instance of LazyLoad
  window.addEventListener(
    "LazyLoad::Initialized",
    function (event) {
      window.lazyLoadInstance = event.detail.instance;
    },
    false
  );
  document.addEventListener('DOMContentLoaded', function () {
    window.lazyLoadInstance?.update();
  });
}

// stellar js
if (stellar.plugins.stellar) {
  for (let key of Object.keys(stellar.plugins.stellar)) {
    let js = stellar.plugins.stellar[key];
    if (key == 'linkcard') {
      stellar.loadScript(js, { defer: true }).then(function () {
        setCardLink(document.querySelectorAll('a.link-card'));
      });
    } else {
      const els = document.getElementsByClassName('stellar-' + key + '-api');
      if (els != undefined && els.length > 0) {
        stellar.jQuery(() => {
          stellar.loadScript(js, { defer: true });
          if (key == 'timeline' || 'memos') {
            stellar.loadScript(stellar.plugins.marked);
          }
        })
      }
    }
  }
}

// preload
if (stellar.plugins.preload) {
  if (stellar.plugins.preload.service == 'instant_page') {
    stellar.loadScript(stellar.plugins.preload.instant_page, {
      defer: true,
      type: 'module',
      integrity: 'sha384-OeDn4XE77tdHo8pGtE1apMPmAipjoxUQ++eeJa6EtJCfHlvijigWiJpD7VDPWXV1'
    })
  } else if (stellar.plugins.preload.service == 'flying_pages') {
    window.FPConfig = {
      delay: 0,
      ignoreKeywords: [],
      maxRPS: 5,
      hoverDelay: 25
    };
    stellar.loadScript(stellar.plugins.preload.flying_pages, { defer: true })
  }
}

function loadFancybox() {
  stellar.loadCSS(stellar.plugins.fancybox.css);
  stellar.loadScript(stellar.plugins.fancybox.js, { defer: true }).then(function () {
    Fancybox.bind(selector, {
      groupAll: true,
      hideScrollbar: false,
      Thumbs: {
        autoStart: false,
      },
      caption: function (fancybox, carousel, slide) {
        return slide.$trigger.alt || null
      }
    });
  })
}
// fancybox
if (stellar.plugins.fancybox) {
  let selector = 'img[fancybox]:not(.error)';
  if (stellar.plugins.fancybox.selector) {
    selector += `, ${stellar.plugins.fancybox.selector}`
  }
  var needFancybox = document.querySelectorAll(selector).length !== 0;
  if (!needFancybox) {
    const els = document.getElementsByClassName('stellar-memos-api');
    if (els != undefined && els.length > 0) {
      needFancybox = true;
    }
  }
  if (needFancybox) {
    stellar.loadCSS(stellar.plugins.fancybox.css);
    stellar.loadScript(stellar.plugins.fancybox.js, { defer: true }).then(function () {
      Fancybox.bind(selector, {
        groupAll: true,
        hideScrollbar: false,
        Thumbs: {
          autoStart: false,
        },
        caption: function (fancybox, carousel, slide) {
          return slide.$trigger.alt || null
        }
      });
    })
  }
}


if (stellar.search.service) {
  if (stellar.search.service == 'local_search') {
    stellar.jQuery(() => {
      stellar.loadScript('/js/search/local-search.js', { defer: true }).then(function () {
        var $inputArea = $("input#search-input");
        if ($inputArea.length == 0) {
          return;
        }
        var $resultArea = document.querySelector("div#search-result");
        $inputArea.focus(function () {
          var path = stellar.search[stellar.search.service]?.path || '/search.json';
          if (path.startsWith('/')) {
            path = path.substring(1);
          }
          path = stellar.config.root + path;
          const filter = $inputArea.attr('data-filter') || '';
          searchFunc(path, filter, 'search-input', 'search-result');
        });
        $inputArea.keydown(function (e) {
          if (e.which == 13) {
            e.preventDefault();
          }
        });
        var observer = new MutationObserver(function (mutationsList, observer) {
          if (mutationsList.length == 1) {
            if (mutationsList[0].addedNodes.length) {
              $('.search-wrapper').removeClass('noresult');
            } else if (mutationsList[0].removedNodes.length) {
              $('.search-wrapper').addClass('noresult');
            }
          }
        });
        observer.observe($resultArea, { childList: true });
      });
    })
  }
}


// heti
if (stellar.plugins.heti) {
  stellar.loadCSS(stellar.plugins.heti.css);
  stellar.loadScript(stellar.plugins.heti.js, { defer: true }).then(function () {
    const heti = new Heti('.heti');

    // Copied from heti.autoSpacing() without DOMContentLoaded.
    // https://github.com/sivan/heti/blob/eadee6a3b748b3b7924a9e7d5b395d4bce479c9a/js/heti-addon.js
    //
    // We managed to minimize the code modification to ensure .autoSpacing()
    // is synced with upstream; therefore, we use `.bind()` to emulate the 
    // behavior of .autoSpacing() so we can even modify almost no code.
    void (function () {
      const $$rootList = document.querySelectorAll(this.rootSelector)

      for (let $$root of $$rootList) {
        this.spacingElement($$root)
      }
    }).bind(heti)();

    stellar.plugins.heti.enable = false;
  });
}

if (stellar.plugins.copycode) {
  stellar.loadScript(stellar.plugins.copycode.js, { defer: true })
}

// plotly 图表，页面上有图才加载
if (stellar.plugins.plot && document.querySelector('.plot[data-src]')) {
  stellar.loadScript(stellar.plugins.plot.js, { defer: true })
}

const darkmode = {
  switch: (mode) => {
    const modeTexts = {
      "true": "深色模式",
      "false": "浅色模式",
      "auto": "跟随系统"
    };
    window.localStorage.setItem('darkmode', mode);
    // 侧栏的开关按这个属性换图标，见 css/_layouts/sidebar/footer.styl
    document.documentElement.dataset.darkmode = mode;
    var enableDarkmode = mode == 'true' || (mode == 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (enableDarkmode) {
      document.documentElement.classList.add('global-darkmode');
    } else {
      document.documentElement.classList.remove('global-darkmode');
    }
    window.currentTheme = enableDarkmode ? 'dark' : 'light';
    var utterances = document.querySelector('.utterances-frame')
    if (utterances) {
      const message = {
        type: 'set-theme',
        theme: window.currentTheme === 'dark' ? 'github-dark' : 'github-light'
      };
      utterances.contentWindow.postMessage(message, 'https://utteranc.es');
    }
    hud.toast(modeTexts[mode], 1000);
  },
  next: () => {
    const mode = window.localStorage.getItem('darkmode');
    if (mode == 'true') {
      darkmode.switch('false');
    } else if (mode == 'false') {
      darkmode.switch('auto');
    } else {
      darkmode.switch('true');
    }
  }
};

window.onbeforeprint = function () {
  if (window.currentTheme == 'dark') {
    document.documentElement.classList.remove('global-darkmode');
  }
}

window.onafterprint = function () {
  if (window.currentTheme == 'dark') {
    document.documentElement.classList.add('global-darkmode');
  }
}