// Keep the originating camera or album in place while a separate live WebGL scene is open.
(() => {
  const enter = document.querySelector('[data-walk-open]');
  const exit = document.querySelector('[data-walk-exit]');
  const isWalk = new URLSearchParams(location.search).get('walk') === 'realistic';
  if (isWalk && exit) {
    function leave(event) {
      if (window.name !== 'at-once-walk' || window.parent === window) return;
      event.preventDefault();
      window.parent.postMessage('at-once:exit-walk', location.origin);
    }
    exit.addEventListener('click', leave);
    window.addEventListener('keydown', event => {if(event.key==='Escape'){event.preventDefault();exit.click();}});
    return;
  }
  if (!enter) return;
  if (location.protocol === 'file:') {
    enter.href='http://127.0.0.1:8789/site/?walk=realistic';
    enter.target='_blank';
    enter.rel='noopener';
    enter.title='启动本机展厅服务后可进入漫游';
    return;
  }
  let overlay, frame;
  function show(url) {
    if (overlay?.open) return;
    overlay = document.createElement('dialog');
    overlay.className = 'walk-overlay';
    overlay.setAttribute('aria-label', '写实漫游');
    frame = document.createElement('iframe');
    frame.title = '可自由行走的写实展厅';
    frame.name = 'at-once-walk';
    frame.src = url;
    overlay.append(frame);
    document.body.append(overlay);
    overlay.addEventListener('cancel', e => {e.preventDefault();history.back();});
    document.documentElement.classList.add('walk-overlay-open');
    overlay.showModal();
    frame.focus();
  }
  function hide() {
    if (!overlay) return;
    overlay.close();
    overlay.remove();
    overlay = frame = null;
    document.documentElement.classList.remove('walk-overlay-open');
    enter.focus({preventScroll:true});
  }
  enter.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) return;
    event.preventDefault();
    history.pushState({...history.state, walkOverlay:enter.href}, '', location.href);
    show(enter.href);
  });
  window.addEventListener('message', event => {
    if (frame && event.origin === location.origin && event.source === frame.contentWindow && event.data === 'at-once:exit-walk') history.back();
  });
  window.addEventListener('popstate', event => {
    if (event.state?.walkOverlay && new URL(event.state.walkOverlay).origin === location.origin) show(event.state.walkOverlay);
    else hide();
  });
})();
