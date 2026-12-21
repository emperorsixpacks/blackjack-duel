// Injected into every page: visible cursor, click ripple, ring highlight, player badge.
(() => {
  const add = () => {
    if (document.getElementById('__cur')) return;
    const st = document.createElement('style');
    st.textContent = `
      #__cur{position:fixed;z-index:2147483647;width:22px;height:22px;left:-50px;top:-50px;pointer-events:none;transition:none;filter:drop-shadow(0 2px 3px #000a)}
      #__cur svg{width:22px;height:22px}
      .__rip{position:fixed;z-index:2147483646;width:14px;height:14px;margin:-7px;border-radius:50%;border:3px solid #e6b84a;pointer-events:none;animation:__r .5s ease-out forwards}
      @keyframes __r{to{transform:scale(3.2);opacity:0}}
      .__ring{outline:3px solid #e6b84a !important;outline-offset:4px;border-radius:8px;transition:outline-color .2s}
      #__badge{position:fixed;z-index:2147483645;left:14px;bottom:14px;padding:6px 14px;border-radius:999px;font:700 14px system-ui,sans-serif;letter-spacing:.06em;color:#fff;box-shadow:0 2px 10px #0008}
      #mute{display:none !important}`;
    document.head.appendChild(st);
    const c = document.createElement('div'); c.id = '__cur';
    c.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 2l7 19 3-8 8-3z" fill="#fff" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    document.body.appendChild(c);
    const b = document.createElement('div'); b.id = '__badge';
    b.textContent = window.__BADGE_TEXT || ''; b.style.background = window.__BADGE_COLOR || '#444';
    document.body.appendChild(b);
    document.addEventListener('mousemove', (e) => { c.style.left = e.clientX - 3 + 'px'; c.style.top = e.clientY - 2 + 'px'; }, true);
    document.addEventListener('mousedown', (e) => { const r = document.createElement('div'); r.className = '__rip'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px'; document.body.appendChild(r); setTimeout(() => r.remove(), 600); }, true);
  };
  if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
})();
