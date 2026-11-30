const links = [...document.querySelectorAll('#angles a')];
const image = document.querySelector('#main-image');
const enlarge = document.querySelector('#enlarge');
const openDetail = document.querySelector('#open-detail');
const detail = document.querySelector('#detail');
const status = document.querySelector('#status');
const back = document.querySelector('#back');
const modes = document.querySelector('#light-modes');
const wash = modes.querySelector('[value="wash"]');
const fill = modes.querySelector('[value="fill"]');
const embedded = window.parent !== window;
back.hidden = !embedded && location.protocol === 'file:';
let current;
let pending = 0;
let comparisonPrefetch;

async function showAngle(hash) {
  const washOnly = hash === '#once-wash';
  const link = links.find(item => item.hash === (washOnly ? '#once' : hash)) || links[0];
  const isOnce = link.hash === '#once';
  modes.hidden = !isOnce;
  document.body.classList.toggle('has-comparison', isOnce);
  wash.checked = washOnly;
  fill.checked = !washOnly;
  const version = ++pending;
  current = link;
  for (const item of links) {
    if (item === link) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
  const lighting = washOnly ? '基础洗墙' : '叠加跨廊补光';
  image.alt = link.dataset.description + (isOnce ? '，' + lighting : '');
  enlarge.setAttribute('aria-label', '放大' + image.alt);
  image.src = washOnly ? wash.dataset.image : link.dataset.image;
  enlarge.href = openDetail.href = image.src;
  const walk = document.querySelector('[data-walk-open]');
  const walkBase = location.protocol === 'file:' ? 'http://127.0.0.1:8789/site/' : '../';
  walk.href = walkBase + '?walk=realistic&at=' + link.hash.slice(1);
  back.href = link.dataset.focus ? '../?focus=' + encodeURIComponent(link.dataset.focus) : '../';
  document.title = link.innerText.trim() + ' · 写实光照预览 · AT ONCE';
  status.hidden = true;
  enlarge.hidden = false;
  openDetail.hidden = false;
  try {
    await image.decode();
    if (version !== pending) return;
    image.style.aspectRatio = image.naturalWidth + "/" + image.naturalHeight;
    if (isOnce && !comparisonPrefetch) {
      comparisonPrefetch = new Image();
      comparisonPrefetch.fetchPriority = 'low';
      comparisonPrefetch.src = washOnly ? link.dataset.image : wash.dataset.image;
    }
  } catch {
    if (version !== pending) return;
    enlarge.hidden = true;
    openDetail.hidden = true;
    status.textContent = '这个机位的渲染图暂未载入。可以切换机位或刷新重试。';
    status.hidden = false;
  }
}

for (const link of links) {
  link.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    history.replaceState(null, '', link.hash);
    showAngle(link.hash);
  });
}
modes.addEventListener('change', () => {
  const hash = wash.checked ? '#once-wash' : '#once';
  history.replaceState(null, '', hash);
  showAngle(hash);
});
window.addEventListener('hashchange', () => showAngle(location.hash));
showAngle(location.hash);

function closeGallery() {
  window.parent.postMessage('at-once:close-lighting', location.origin);
}
if (embedded) back.addEventListener('click', event => {event.preventDefault();closeGallery();});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && embedded && !detail.open) {event.preventDefault();closeGallery();}
});

for (const link of [enlarge, openDetail]) {
  link.addEventListener('click', async event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !detail.showModal) return;
    event.preventDefault();
    const large = document.querySelector('#detail-image');
    large.src = image.src;
    large.alt = image.alt;
    document.querySelector('#detail-title').textContent = current.innerText.trim() + (modes.hidden ? '' : (wash.checked ? ' · 基础洗墙' : ' · 叠加跨廊补光'));
    detail.showModal();
    const scroller = document.querySelector('#detail-scroll');
    try {await large.decode();} catch {detail.close();return;}
    scroller.scrollTo((large.width - scroller.clientWidth) / 2, (large.height - scroller.clientHeight) / 2);
  });
}
document.querySelector('#close-detail').addEventListener('click', () => detail.close());
