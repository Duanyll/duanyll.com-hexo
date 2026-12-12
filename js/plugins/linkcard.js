// 给卡片链接填上网站的标题、简介和图标。卡片的结构见 css/_layouts/components/card.styl。
// 最初改自 CardLink: https://github.com/Lete114/CardLink
//
// 一般的网址问 site-info 接口（站点仓库的 workers/site-info）。
// GitHub 的仓库链接改问 GitHub，多显示 star、fork、许可证和语言；问不到时退回一般的做法。

const SITE_INFO_API = 'https://api.duanyll.com/v1/site-info?url=';

// Lucide 的 star、git-fork、scale，见主题目录的 icons/
const CARD_ICONS = {
  stars: '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16z"/>',
  forks: '<circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9"/><path d="M12 12v3"/>',
  license: '<path d="M12 3v18"/><path d="m19 8 3 8a5 5 0 0 1-6 0zV7"/><path d="M3 7h1a17 17 0 0 0 8-2 17 17 0 0 0 8 2h1"/><path d="m5 8 3 8a5 5 0 0 1-6 0zV7"/><path d="M7 21h10"/>',
};

// site-info 返回的文字里带着 HTML 实体（&amp; 之类），转回普通文字。
// DOMParser 解析出来的文档不会执行脚本、不会加载图片
function decodeEntities(text) {
  return new DOMParser().parseFromString(text, 'text/html').documentElement.textContent;
}

// 文章里自己写了标题的卡片没有 data-autofill，标题不动
function setCardTitle(card, title) {
  if (title && (card.dataset.autofill || '').split(',').includes('title')) {
    card.querySelector('.card-title').textContent = title;
    card.title = title;
  }
}

function fillLinkCard(card, info) {
  setCardTitle(card, info.title && decodeEntities(info.title));
  if (info.desc) {
    card.querySelector('.card-desc').textContent = decodeEntities(info.desc);
  }
  if (info.icon) {
    // 先试着加载，加载不出来（网站没有图标）就留着默认的链接图标
    const image = new Image();
    image.onload = () => {
      const icon = card.querySelector('.card-icon');
      icon.style.backgroundImage = 'url("' + image.src + '")';
      icon.classList.add('loaded');
    };
    image.src = info.icon;
  }
}

function fillGithubCard(card, repo) {
  card.classList.add('github');
  setCardTitle(card, repo.name.replace('/', ' / '));
  if (repo.description) {
    card.querySelector('.card-desc').textContent = repo.description;
  }
  const stats = document.createElement('span');
  stats.className = 'card-stats';
  const add = (icon, text) => {
    if (text == null || text === '') return;
    const item = document.createElement('span');
    if (icon) {
      item.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + CARD_ICONS[icon] + '</svg>';
    }
    item.append(text);
    stats.appendChild(item);
  };
  add('stars', util.compact(repo.stars));
  add('forks', util.compact(repo.forks));
  add('license', repo.license);
  add(null, repo.language);
  card.querySelector('.card-site').appendChild(stats);
}

function fetchSiteInfo(card) {
  return fetch(SITE_INFO_API + encodeURIComponent(card.href))
    .then((response) => {
      if (!response.ok) throw new Error('site-info ' + response.status);
      return response.json();
    })
    .then((info) => fillLinkCard(card, info));
}

function setCardLink(cards) {
  cards.forEach((card) => {
    let url;
    try {
      url = new URL(card.href);
    } catch (error) {
      return;
    }
    // 网址只显示域名
    card.querySelector('.card-url').textContent = url.hostname.replace(/^www\./, '');

    const repo = url.hostname == 'github.com' && url.pathname.match(/^\/([\w.-]+\/[\w.-]+)\/?$/);
    const request = repo
      ? util.ghRepo(repo[1]).then((info) => fillGithubCard(card, info)).catch(() => fetchSiteInfo(card))
      : fetchSiteInfo(card);
    request.catch((error) => console.error(error));
  });
}
