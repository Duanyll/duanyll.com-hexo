// 给卡片链接填上网站的标题、简介和图标。卡片的结构见 css/_layouts/components/card.styl。
// 最初改自 CardLink: https://github.com/Lete114/CardLink

const SITE_INFO_API = 'https://api.duanyll.com/v1/site-info?url=';

function fillLinkCard(card, info) {
  // 文章里自己写了标题的卡片没有 data-autofill，标题不动
  if (info.title && (card.dataset.autofill || '').split(',').includes('title')) {
    card.querySelector('.card-title').textContent = info.title;
    card.title = info.title;
  }
  if (info.desc) {
    card.querySelector('.card-desc').textContent = info.desc;
  }
  if (info.icon) {
    card.querySelector('.card-icon').style.backgroundImage = 'url("' + info.icon + '")';
  }
}

function setCardLink(cards) {
  cards.forEach((card) => {
    fetch(SITE_INFO_API + encodeURIComponent(card.href))
      .then((response) => {
        if (!response.ok) throw new Error('site-info ' + response.status);
        return response.json();
      })
      .then((info) => fillLinkCard(card, info))
      .catch((error) => console.error(error));
  });
}
