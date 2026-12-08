// The script Snaprun installs in its own isolated JS world on each page.
// The page can't see or change it: the world shares the DOM, not globals.
// The build turns this file into the Swift constant `webScript`
// (Plugins/EmbedJS), so the helper stays one binary.
//
// snapshot() lists what a person can act on (links, buttons, fields,
// controls), headings, dialogs and alerts, and the visible text blocks, each
// on screen and not covered by something else. It returns compact rows the
// helper turns into the listing: [index, role, name, value, id, x, y, w, h, states].
// Names follow the accessible-name rules that matter in practice
// (aria-labelledby, aria-label, <label>, alt, text, title, placeholder).
(() => {
  // Bump with every change: a page holding an older copy gets this one.
  const VERSION = 20;
  if (window.__snaprun && window.__snaprun.version === VERSION) return;
  // loadId: a new one per document, so the mod knows when a page has loaded since its last screenshot.
  const S = (window.__snaprun = { version: VERSION, els: [], last: performance.now(), loadId: Math.random().toString(36).slice(2, 9) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Whitespace collapsed; zero-width characters (Meta names icon buttons "\u200b") dropped.
  const flat = (s) => (s || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  // Waiters woken by the next change, so waits react at once instead of polling.
  const waiters = [];
  const mark = () => {
    S.last = performance.now();
    while (waiters.length) waiters.pop()();
  };
  const change = (ms) => new Promise((r) => { waiters.push(r); setTimeout(r, ms); });
  // Changes that change nothing don't count: an attribute written with the
  // value it had, and style churn (tickers, hover effects, JS animations).
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') {
        if (m.attributeName === 'style') continue;
        if (m.target.getAttribute && m.target.getAttribute(m.attributeName) === m.oldValue) continue;
      }
      return mark();
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  addEventListener('scroll', mark, { capture: true, passive: true });
  // Finished downloads, observed as they end: the timing buffer
  // getEntriesByType reads stops at 250 entries on long-lived apps.
  try { new PerformanceObserver(() => mark()).observe({ type: 'resource' }); } catch (e) {}
  // The animation frame paints the step's effect; a covered window may stop
  // frames, so a timer stands in after 34 ms.
  const frame = () => new Promise((r) => {
    let done = false;
    const f = () => { if (!done) { done = true; r(); } };
    requestAnimationFrame(f);
    setTimeout(f, 34);
  });
  // A navigation to another document is starting: through a browser that
  // gives no page events (the extension, the pane), settle() says so instead
  // of reading the old page.
  if (window.navigation) {
    navigation.addEventListener('navigate', (e) => {
      if (e.destination && e.destination.sameDocument === false) S.leaving = performance.now();
      mark();
    });
  }

  const INPUT = { checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button',
    image: 'button', file: 'button', color: 'button', search: 'search', password: 'secure', range: 'slider' };
  const ARIA = { button: 'button', link: 'link', checkbox: 'checkbox', radio: 'radio', switch: 'switch', tab: 'tab',
    menuitem: 'menuitem', menuitemcheckbox: 'checkbox', menuitemradio: 'radio', option: 'option', combobox: 'popup',
    textbox: 'field', searchbox: 'search', slider: 'slider', spinbutton: 'stepper', treeitem: 'cell', heading: 'heading',
    dialog: 'dialog', alertdialog: 'dialog', alert: 'alert', status: 'alert', presentation: null, none: null };
  const EDITABLE = new Set(['', 'true', 'plaintext-only']);
  const ACTIVE = 'a[href],button,input,select,textarea,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=option]';

  const roleOf = (el) => {
    const t = el.tagName;
    const aria = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (t === 'INPUT') {
      const ty = (el.type || 'text').toLowerCase();
      if (ty === 'hidden') return null;
      if (aria === 'switch') return 'switch';
      return INPUT[ty] || 'field';
    }
    if (t === 'TEXTAREA') return 'textarea';
    // A native <select> (its menu is the OS's: choose by text) apart from a
    // custom dropdown (role combobox: click it open, then click the option).
    if (t === 'SELECT') return 'select';
    if (EDITABLE.has(el.getAttribute('contenteditable')) && !(el.parentElement && el.parentElement.isContentEditable)) return 'textarea';
    if (aria && aria in ARIA) return ARIA[aria];
    if (t === 'A' && el.hasAttribute('href')) return 'link';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    // A label that opens a file picker ("Upload from computer") is a button.
    if (t === 'LABEL' && el.control && el.control.type === 'file') return 'button';
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (t === 'DIALOG' && el.open) return 'dialog';
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0 && t !== 'BODY' && t !== 'HTML') return 'button?';
    return undefined;
  };

  const byIds = (el, ids) => flat(ids.split(/\s+/).map((id) => {
    const n = (el.getRootNode().getElementById ? el.getRootNode().getElementById(id) : null) || document.getElementById(id);
    return n ? n.innerText || n.textContent : '';
  }).join(' '));

  // Choices (options, tabs, menu items, toggles, buttons, links) get their
  // icons' text too, whatever the name came from: Meta's "Post to" lists a
  // Facebook Page "Acme" and an Instagram account "acme".
  const CHOICES = ['option', 'menuitem', 'checkbox', 'radio', 'switch', 'tab', 'button', 'link', 'popup', 'cell'];
  const iconText = (el) => {
    const out = [];
    for (const i of el.querySelectorAll('img[alt],[role=img][aria-label],svg[aria-label],svg title,i[aria-label],[data-icon-name]')) {
      const t = flat(i.tagName === 'title' ? i.textContent : i.getAttribute('alt') || i.getAttribute('aria-label') || i.getAttribute('data-icon-name'));
      if (t && t.length < 40) out.push(t);
    }
    return out;
  };
  const nameOf = (el, role) => {
    const base = baseName(el, role);
    if (!base || !CHOICES.includes(role)) return base;
    const icons = iconText(el).filter((t) => !base.toLowerCase().includes(t.toLowerCase()));
    return icons.length ? cut(icons.join(' ') + ' ' + base, 100) : base;
  };
  const baseName = (el, role) => {
    const by = el.getAttribute('aria-labelledby');
    if (by) { const s = byIds(el, by); if (s) return s; }
    const al = flat(el.getAttribute('aria-label'));
    if (al) return al;
    const t = el.tagName;
    if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') {
      if (t === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return flat(el.value) || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : '');
      if (t === 'INPUT' && el.type === 'image') return flat(el.alt || el.value);
      const labels = el.labels ? [...el.labels].map((l) => {
        // A label's text without the control's own text (a select's options).
        const c = l.cloneNode(true);
        c.querySelectorAll('select,textarea,option').forEach((x) => x.remove());
        return c.textContent;
      }).join(' ') : '';
      let given = flat(labels) || flat(el.placeholder) || flat(el.getAttribute('aria-placeholder')) || flat(el.title);
      // A file input laid over a button (opacity 0, TikTok's "Upload cover"): the button's name.
      if (!given && t === 'INPUT' && el.type === 'file') {
        const r = el.getBoundingClientRect();
        const under = r.width * r.height >= 4 ? el.ownerDocument.elementsFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2).find((n) => n !== el && !n.contains(el) && flat(n.innerText)) : null;
        if (under) given = cut(flat(under.innerText), 60);
      }
      return given || (['checkbox', 'switch', 'radio'].includes(role) ? rowText(el) : '');
    }
    if (t === 'IMG') return flat(el.alt || el.title);
    if (role === 'textarea') return flat(el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.title);
    if (role === 'dialog' || role === 'alert') {
      const h = el.querySelector('h1,h2,h3,h4,[role=heading]');
      if (role === 'dialog' && h) return flat(h.innerText);
      return cut(flat(el.innerText), 160);
    }
    const inner = flat(el.innerText);
    if (inner) return cut(inner, 100);
    const icon = el.querySelector('img[alt],[aria-label],svg title');
    if (icon) return flat(icon.getAttribute('alt') || icon.getAttribute('aria-label') || icon.textContent);
    const own = flat(el.title || el.getAttribute('data-tooltip') || el.getAttribute('data-tip'));
    if (own || !['switch', 'checkbox', 'radio', 'button'].includes(role)) return own;
    return rowText(el);
  };

  // An unnamed toggle: the text of the row it sits in (TikTok's "Disclose").
  // The text just before it first, and never a row that holds another toggle.
  const TOGGLES = 'input[type=checkbox],input[type=radio],[role=switch],[role=checkbox],[role=radio]';
  const others = (p, el) => [...p.querySelectorAll(TOGGLES)].some((o) => o !== el && !el.contains(o) && !o.contains(el));
  const rowText = (el) => {
    for (let p = el.parentElement, k = 0; p && k < 3; p = p.parentElement, k++) {
      if (others(p, el)) break;
      const t = flat(p.innerText);
      if (t) return cut(t, 60);
    }
    // Rows that share a box with other toggles: the text just before this one.
    for (let n = el, k = 0; n && k < 3; n = n.parentElement, k++) {
      for (let s = n.previousElementSibling, m = 0; s && m < 3; s = s.previousElementSibling, m++) {
        if (s.matches(TOGGLES) || s.querySelector(TOGGLES)) break;
        const t = flat(s.textContent);
        if (t) return cut(t, 60);
      }
    }
    return '';
  };

  const valueOf = (el, role) => {
    const t = el.tagName;
    if (role === 'secure') return el.value ? '•'.repeat(Math.min(el.value.length, 8)) : '';
    if (t === 'SELECT') return flat(el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].text : '');
    if (t === 'INPUT' && el.type === 'file') return el.files && el.files.length ? [...el.files].map((f) => f.name).join(', ') : '';
    // A spin field (Meta's hours and minutes) may keep its value in ARIA only.
    const aria = el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow');
    if ((t === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image'].includes(el.type)) || t === 'TEXTAREA') return el.value || aria || '';
    if (role === 'textarea') return cut(flat(el.innerText), 200);
    const av = el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow');
    if (av) return av;
    // A dropdown named by aria (popup "Select date") shows its choice as text ("Dec 3, 2026").
    if (role === 'popup' || (role === 'button' && el.hasAttribute('aria-haspopup'))) {
      const by = el.getAttribute('aria-labelledby');
      const named = flat(el.getAttribute('aria-label')) || (by ? byIds(el, by) : '');
      const txt = flat(el.innerText);
      if (named && txt && txt.toLowerCase() !== named.toLowerCase()) return cut(txt, 100);
    }
    return '';
  };

  const idOf = (el) => {
    const id = el.id;
    if (id && /^[A-Za-z][\w-]{0,39}$/.test(id) && !/\d{4,}/.test(id)) return id;
    return el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa') || el.getAttribute('name') || '';
  };

  const deepActive = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  };

  const statesOf = (el, role, focused, activeIds) => {
    const s = [];
    // The option a typeahead has highlighted (Return would pick it).
    if (el.id && activeIds && activeIds.has(el.id)) s.push('active');
    const a = (k) => el.getAttribute(k);
    if (el.disabled || a('aria-disabled') === 'true') s.push('disabled');
    if (el.checked === true || a('aria-checked') === 'true') s.push('checked');
    else if (a('aria-checked') === 'mixed' || el.indeterminate) s.push('mixed');
    else if (role === 'checkbox' || role === 'switch' || role === 'radio') s.push('unchecked');
    if (a('aria-selected') === 'true' || a('aria-pressed') === 'true' || (a('aria-current') && a('aria-current') !== 'false')) s.push('selected');
    if (a('aria-expanded') === 'true' || (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.open)) s.push('expanded');
    else if (a('aria-expanded') === 'false' || el.tagName === 'SUMMARY') s.push('collapsed');
    if (el.required || a('aria-required') === 'true') s.push('required');
    if (el.readOnly || a('aria-readonly') === 'true') s.push('readonly');
    if (el === focused) s.push('focused');
    // A spin field: set it by stepping, not typing.
    if (el.getAttribute('role') === 'spinbutton') s.push('spin');
    return s.join(' ');
  };

  // Where a frame's content sits in the top page: its box, less borders and padding.
  const frameBox = (doc) => {
    let x = 0, y = 0, clip = { l: 0, t: 0, r: innerWidth, b: innerHeight };
    let w = doc.defaultView;
    while (w && w.frameElement) {
      const f = w.frameElement;
      const r = f.getBoundingClientRect();
      const cs = w.parent.getComputedStyle(f);
      const ox = r.left + f.clientLeft + parseFloat(cs.paddingLeft), oy = r.top + f.clientTop + parseFloat(cs.paddingTop);
      x += ox; y += oy;
      clip = { l: Math.max(0, ox), t: Math.max(0, oy), r: Math.min(innerWidth, ox + f.clientWidth), b: Math.min(innerHeight, oy + f.clientHeight) };
      w = w.parent;
    }
    return { x, y, clip };
  };

  // Where an element shows: its own box, or for a hidden 0x0 input behind a
  // drawn track (a switch, a checkbox), its parent's.
  const shownRect = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width * r.height >= 4 || !el.parentElement) return r;
    const pr = el.parentElement.getBoundingClientRect();
    return pr.width * pr.height >= 4 ? pr : r;
  };

  // The part of a rect inside the viewport (and its frame), or null.
  const visiblePart = (r, box) => {
    const l = Math.max(r.left + box.x, box.clip.l), t = Math.max(r.top + box.y, box.clip.t);
    const rr = Math.min(r.right + box.x, box.clip.r), b = Math.min(r.bottom + box.y, box.clip.b);
    return rr - l >= 1 && b - t >= 1 ? { l, t, r: rr, b } : null;
  };

  // Whether a click at the element's visible center reaches it, or what covers it.
  const coverOf = (el, part, box) => {
    const root = el.getRootNode();
    const cx = (part.l + part.r) / 2 - box.x, cy = (part.t + part.b) / 2 - box.y;
    const hit = (root.elementFromPoint ? root : el.ownerDocument).elementFromPoint(cx, cy);
    if (!hit || hit === el || el.contains(hit)) return null;
    if (hit.contains(el)) {
      // What holds it answers at its center: it is there unless a box between them clips it away.
      for (let p = el.parentElement; p && p !== hit; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
        const r = p.getBoundingClientRect();
        if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return hit;
      }
      return null;
    }
    if (el.labels && [...el.labels].some((l) => l.contains(hit))) return null;
    const lab = hit.closest && hit.closest('label');
    if (lab && lab.control === el) return null;
    return hit;
  };

  // The open modal dialog, if any (the last in document order is usually on top).
  const openModal = () => {
    let modal = null;
    for (const el of document.querySelectorAll('[aria-modal="true"],dialog[open]')) {
      if (el.tagName === 'DIALOG' && !el.matches(':modal')) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < 400 || !el.checkVisibility({ visibilityProperty: true })) continue;
      modal = el;
    }
    return modal;
  };

  // scratch: a read for a lookup, which must not replace S.els (the indexes
  // the mod's refs point at); its elements come back in .els instead.
  S.snapshot = (maxText, scratch) => {
    const t0 = performance.now();
    const els = [];
    if (!scratch) S.els = els;
    const rows = [];
    const listed = new Set();
    const hidden = new Set(); // covered by something on top: their text isn't shown either
    let above = 0, below = 0, covered = 0, frames = 0;
    const focused = deepActive();
    const activeIds = new Set([...document.querySelectorAll('[aria-activedescendant]')].map((e) => e.getAttribute('aria-activedescendant')));
    const vw = innerWidth, vh = innerHeight;
    const roots = [];
    const boxes = new Map();
    const boxFor = (doc) => { let b = boxes.get(doc); if (!b) { b = frameBox(doc); boxes.set(doc, b); } return b; };

    const consider = (el, role, box) => {
      if (role === 'button?') {
        role = 'button';
        const r = el.getBoundingClientRect();
        if (r.width * r.height > vw * vh * 0.25) return;
      }
      if (!el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) return;
      if (el.closest('[inert]')) return;
      let r = el.getBoundingClientRect();
      let viaParent = false;
      // A hidden 0x0 checkbox or switch input behind a drawn track: the track stands in.
      if (r.width * r.height < 4 && ['checkbox', 'switch', 'radio'].includes(role) && el.parentElement) {
        const pr = el.parentElement.getBoundingClientRect();
        if (pr.width * pr.height >= 4) { r = pr; viaParent = true; }
      }
      if (r.width * r.height < 4 && el !== focused) return;
      const part = visiblePart(r, box);
      if (!part) {
        if (role === 'text') return;
        if (r.bottom + box.y <= 0) above++; else below++;
        return;
      }
      if (!viaParent && role !== 'heading' && role !== 'dialog' && role !== 'alert' && coverOf(el, part, box)) { covered++; hidden.add(el); return; }
      const name = cut(nameOf(el, role), 160);
      if (!name && (role === 'link' || role === 'heading' || role === 'alert')) return;
      // A dialog's own text is listed under it (its name is only its heading).
      if (role !== 'dialog') listed.add(el);
      els.push(el);
      rows.push([els.length - 1, role, name, cut(flat(valueOf(el, role)), 200), idOf(el),
        Math.round(r.left + box.x), Math.round(r.top + box.y), Math.round(r.width), Math.round(r.height),
        statesOf(el, role, focused, activeIds)]);
    };

    // Elements a person can act on, in document order, through open shadow
    // roots and same-origin frames.
    const pointerish = [];
    const walk = (root, box) => {
      roots.push([root, box]);
      for (const el of root.querySelectorAll('*')) {
        const role = roleOf(el);
        if (role) consider(el, role, box);
        else if (role === undefined && !el.closest('svg') && el.tagName !== 'LABEL' && el.tagName !== 'BODY' && el.tagName !== 'HTML') pointerish.push([el, box]);
        if (el.shadowRoot) walk(el.shadowRoot, box);
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          let doc = null;
          try { doc = el.contentDocument; } catch (e) {}
          if (doc && doc.documentElement) walk(doc, boxFor(doc));
          else frames++;
        }
      }
    };
    // A modal dialog open: list only it (the page behind is inert to a person too).
    const modal = openModal();
    if (modal) {
      consider(modal, 'dialog', boxFor(document));
      walk(modal, boxFor(document));
    } else {
      walk(document, boxFor(document));
    }

    // Clickable elements with no role (a div with a click handler): on screen,
    // with a pointer cursor its parent doesn't have, and nothing listed inside.
    for (const [el, box] of pointerish) {
      const r = el.getBoundingClientRect();
      if (!visiblePart(r, box) || r.width * r.height > vw * vh * 0.25) continue;
      const cs = getComputedStyle(el);
      if (cs.cursor !== 'pointer') continue;
      const p = el.parentElement;
      if (p && getComputedStyle(p).cursor === 'pointer') continue;
      if (el.querySelector(ACTIVE) || el.closest(ACTIVE)) continue;
      consider(el, 'button', box);
    }

    // Visible text: each block's own text (its inline descendants), unless it
    // sits inside something already listed.
    const inListed = new Map();
    const insideListed = (el) => {
      if (!el) return false;
      if (inListed.has(el)) return inListed.get(el);
      // A label's text is already the name of the field it labels.
      const v = listed.has(el) || hidden.has(el) || (el.tagName === 'LABEL' && !!el.control && listed.has(el.control)) || insideListed(el.parentElement || (el.parentNode && el.parentNode.host) || null);
      inListed.set(el, v);
      return v;
    };
    const blockCache = new Map();
    const isBlock = (el) => {
      let v = blockCache.get(el);
      if (v === undefined) { const d = getComputedStyle(el).display; v = d !== 'inline' && d !== 'contents'; blockCache.set(el, v); }
      return v;
    };
    const shown = new Map();
    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'OPTION', 'TITLE']);
    const blocks = new Map();
    for (const [root, box] of roots) {
      const tw = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) {
        if (!/\S/.test(n.data)) continue;
        const p = n.parentElement;
        if (!p || SKIP.has(p.tagName)) continue;
        let vis = shown.get(p);
        if (vis === undefined) {
          vis = !!visiblePart(p.getBoundingClientRect(), box) && p.checkVisibility({ visibilityProperty: true });
          shown.set(p, vis);
        }
        if (!vis || insideListed(p)) continue;
        let b = p;
        while (b && !isBlock(b) && b.parentElement) b = b.parentElement;
        let list = blocks.get(b);
        if (!list) { list = [box]; blocks.set(b, list); }
        list.push(n.data);
      }
    }
    let texts = 0;
    for (const [b, [box, ...parts]] of blocks) {
      if (texts >= maxText) break;
      const name = cut(flat(parts.join(' ')), 160);
      if (name.length < 2 || !/[\p{L}\p{N}]/u.test(name)) continue;
      const r = b.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue; // screen-reader-only text
      // Text under something else (a dialog, a banner) is not what a person sees.
      const part = visiblePart(r, box);
      if (!part || coverOf(b, part, box)) continue;
      els.push(b);
      texts++;
      rows.push([els.length - 1, 'text', name, '', '', Math.round(r.left + box.x), Math.round(Math.max(r.top + box.y, box.clip.t)),
        Math.round(r.width), Math.round(r.height), '']);
    }
    rows.sort((a, b) => (Math.abs(a[6] - b[6]) < 4 ? a[5] - b[5] : a[6] - b[6]));
    const de = document.documentElement;
    // hidden: Chrome shows another tab; real clicks and keys don't land here.
    const out = { url: location.href, title: document.title, rows, above, below, covered, frames, vw, vh, modal: !!modal, load: S.loadId, hidden: document.visibilityState === 'hidden',
      scrollY: Math.round(scrollY), scrollH: Math.round(de.scrollHeight), ms: performance.now() - t0 };
    if (scratch) Object.defineProperty(out, 'els', { value: els, enumerable: false });
    return out;
  };

  // A read packed for a channel that may cut it short: ASCII only (other
  // characters escaped, so lengths count the same everywhere), a header line,
  // then one line per row, so a cut-off read still yields every whole line.
  // The address goes without its query string: the extension withholds
  // results that carry query or cookie data.
  S.pack = (data) => {
    const { rows, ...head } = data;
    if (head.url && head.url.includes('?')) head.url = head.url.split('?')[0] + '?…';
    const text = JSON.stringify(head) + '\n' + rows.map((r) => JSON.stringify(r)).join('\n');
    return text.replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  };

  // Brings element i into view and returns the point to click, or why not.
  S.point = (i) => {
    const el = S.els[i];
    if (!el || !el.isConnected) return { error: 'gone' };
    const doc = el.ownerDocument;
    let box = frameBox(doc);
    let r = shownRect(el);
    let part = visiblePart(r, box);
    if (!part || part.r - part.l < Math.min(r.width, 4) || part.b - part.t < Math.min(r.height, 4)) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      box = frameBox(doc);
      r = shownRect(el);
      part = visiblePart(r, box);
      if (!part) return { error: 'offscreen' };
    }
    const hit = coverOf(el, part, box);
    if (hit) {
      const what = (hit.tagName || '').toLowerCase() + (hit.id ? '#' + hit.id : '') + (flat(hit.innerText) ? ' "' + cut(flat(hit.innerText), 60) + '"' : '');
      return { error: 'covered', by: what };
    }
    return { x: (part.l + part.r) / 2, y: (part.t + part.b) / 2, tag: el.tagName };
  };

  // Focuses field i, selecting its text to replace it or putting the caret at the end.
  S.focus = (i, clear) => {
    S.base();
    const el = S.els[i];
    if (!el || !el.isConnected) return 'gone';
    if (deepActive() !== el) el.focus();
    try {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (clear) el.select(); else el.setSelectionRange(el.value.length, el.value.length);
      } else if (el.isContentEditable) {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        if (!clear) range.collapse(false);
        const sel = el.ownerDocument.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) {}
    return deepActive() === el ? 'ok' : 'not focused';
  };

  // Picks the option of select i whose text (or value) matches.
  S.choose = (i, text) => chooseIn(S.els[i], text);
  const chooseIn = (el, text) => {
    if (!el || el.tagName !== 'SELECT') return { error: 'not a select' };
    const want = flat(text).toLowerCase();
    const opts = [...el.options];
    const o = opts.find((o) => flat(o.text).toLowerCase() === want) || opts.find((o) => o.value.toLowerCase() === want) ||
      opts.find((o) => flat(o.text).toLowerCase().includes(want));
    if (!o) return { error: 'no option "' + text + '"; options: ' + opts.slice(0, 30).map((o) => flat(o.text)).join(' | ') };
    el.focus();
    el.value = o.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { chose: flat(o.text) };
  };

  // Scrolls to the first element whose text, label or placeholder contains
  // `text`, below the viewport top (down) or above its bottom (up).
  // On screen and not clipped away by a panel that scrolls on its own.
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.top >= 0 && r.top < innerHeight)) return false;
    for (let p = el.parentElement || (el.getRootNode() && el.getRootNode().host); p && p !== document.body; p = p.parentElement || (p.getRootNode() && p.getRootNode().host)) {
      const o = getComputedStyle(p).overflowY;
      if (o === 'visible') continue;
      const pr = p.getBoundingClientRect();
      if (r.bottom <= pr.top || r.top >= pr.bottom) return false;
    }
    return true;
  };

  // Whether el scrolls on its own along an axis.
  const scrolls = (el, horizontal) => {
    if (!el || el.nodeType !== 1) return false;
    if (horizontal ? el.scrollWidth <= el.clientWidth + 4 : el.scrollHeight <= el.clientHeight + 4) return false;
    if (el === document.scrollingElement || el === document.documentElement) {
      const o = getComputedStyle(document.body || el)[horizontal ? 'overflowX' : 'overflowY'];
      return o !== 'hidden' && getComputedStyle(el)[horizontal ? 'overflowX' : 'overflowY'] !== 'hidden';
    }
    const o = getComputedStyle(el)[horizontal ? 'overflowX' : 'overflowY'];
    return o === 'auto' || o === 'scroll' || o === 'overlay';
  };
  const up = (el) => el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
  // The largest visible scroller inside root.
  const largestScroller = (root, horizontal) => {
    let best = null, area = 0;
    for (const el of [root, ...root.querySelectorAll('*')]) {
      if (!scrolls(el, horizontal)) continue;
      const r = el.getBoundingClientRect();
      const a = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      if (a > area) { area = a; best = el; }
    }
    return best;
  };
  // What scrolling el should move: el itself, the panel that holds it, or the list inside it.
  const scrollerOf = (el, horizontal) => {
    for (let p = el; p && p !== document.body && p !== document.documentElement; p = up(p)) if (scrolls(p, horizontal)) return p;
    return largestScroller(el, horizontal) || S.scroller(horizontal);
  };
  // What plain scrolling should move: the open panel's own scroller, an open
  // list, the page when it scrolls, else the panel in the middle of the screen
  // (app shells: Meta Business Suite, TikTok and YouTube Studio scroll a panel).
  S.scroller = (horizontal) => {
    const modal = openModal();
    if (modal) { const m = largestScroller(modal, horizontal); if (m) return m; }
    const opened = document.querySelector('[aria-expanded="true"]');
    const controlled = opened && (opened.getAttribute('aria-controls') || opened.getAttribute('aria-owns'));
    const lists = controlled ? [document.getElementById(controlled.split(/\s+/)[0])].filter(Boolean) : opened ? [...document.querySelectorAll('[role=listbox],[role=menu]')] : [];
    for (const box of lists) {
      if (box.checkVisibility() && box.getBoundingClientRect().height > 0) {
        for (let p = box; p && p !== document.body; p = up(p)) if (scrolls(p, horizontal)) return p;
        const inner = largestScroller(box, horizontal);
        if (inner) return inner;
      }
    }
    const doc = document.scrollingElement || document.documentElement;
    if (scrolls(doc, horizontal)) return doc;
    const mid = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    for (let p = mid; p && p !== document.body && p !== document.documentElement; p = up(p)) if (scrolls(p, horizontal)) return p;
    return largestScroller(document.body || doc, horizontal) || doc;
  };
  // One step (80% of the scroller) in a direction: 'moved' or 'no-move'.
  S.scrollStep = (i, dir) => {
    const horizontal = dir === 'left' || dir === 'right';
    const el = i >= 0 && S.els[i] ? scrollerOf(S.els[i], horizontal) : S.scroller(horizontal);
    const before = horizontal ? el.scrollLeft : el.scrollTop;
    const size = el === document.scrollingElement || el === document.documentElement ? (horizontal ? innerWidth : innerHeight) : horizontal ? el.clientWidth : el.clientHeight;
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    el.scrollBy({ [horizontal ? 'left' : 'top']: sign * 0.8 * size, behavior: 'instant' });
    return (horizontal ? el.scrollLeft : el.scrollTop) !== before ? 'moved' : 'no-move';
  };
  // Scrolls until text shows, step by step through lists that load as they
  // scroll (virtualised lists hold only the rows on screen): 'visible',
  // 'scrolled' (jumped to it), or 'none' when the scroller reached its end.
  // both: down to the end, then up from there (a step list doesn't say which way).
  S.scrollUntil = async (text, down, i, both) => {
    const t0 = performance.now();
    for (const dir of both ? [true, false] : [down]) {
      for (let k = 0; k < 400; k++) {
        const f = S.find(text, dir);
        if (f !== 'none') return f;
        if (S.scrollStep(i === undefined ? -1 : i, dir ? 'down' : 'up') === 'no-move') break;
        if (performance.now() - t0 > 20000) return 'cap';
        await S.settle(40, 600);
      }
    }
    return 'none';
  };

  // Text, labels, placeholders and alt text, through open shadow roots too
  // (YouTube Studio's upload dialog is built from them).
  const allNodes = function* (root) {
    const tw = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      yield n;
      if (n.nodeType === 1 && n.shadowRoot) yield* allNodes(n.shadowRoot);
    }
  };
  S.find = (text, down) => {
    const want = text.toLowerCase();
    const vh = innerHeight;
    let best = null;
    for (const n of allNodes(openModal() || document.body || document)) {
      let hay, el;
      if (n.nodeType === 3) { hay = n.data; el = n.parentElement; }
      else { hay = (n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('placeholder') || '') + ' ' + (n.getAttribute('alt') || ''); el = n; }
      if (!el || !hay.toLowerCase().includes(want) || !el.checkVisibility()) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (inView(el) && (r.bottom <= vh || r.height > vh / 2)) return 'visible';
      if (!inView(el) || (down ? r.top >= 0 : r.bottom <= vh)) { if (!best || !down) best = el; if (down) break; }
    }
    if (!best) return 'none';
    best.scrollIntoView({ block: 'center', behavior: 'instant' });
    return 'scrolled';
  };

  // For browsers with no page events: resolves once the DOM, scrolling and
  // finished downloads have been quiet for `quiet` ms and no finite animation
  // runs (or after `cap`), or at once with 'leaving' when the page is
  // navigating to another document.
  // A spinner or an upload's bar that was showing before the step (a video
  // processing while the caption is typed) doesn't hold the step up, nor does
  // an animation that started before it; animations alone wait at most 700 ms.
  S.base = () => {
    S.baseAt = performance.now();
    S.busyBase = new Set(S.busyEls(true));
    S.animBase = new Set(document.getAnimations());
    return 'based';
  };
  S.settle = async (quiet, cap) => {
    const t0 = performance.now();
    const based = S.baseAt && t0 - S.baseAt < 10000;
    const busySkip = based ? S.busyBase : null;
    S.baseAt = 0;
    // Two frames first: the step's own effect gets painted.
    await frame();
    await frame();
    for (;;) {
      if (S.leaving) return 'leaving';
      const [since, anim, busy] = S.quiet(based ? S.animBase : null, busySkip);
      const now = performance.now();
      const animOk = anim === 0 || now - t0 > 700;
      const busyOk = !busy;
      if (since >= quiet && animOk && busyOk && document.readyState !== 'loading') return 'quiet';
      if (now - t0 >= cap) return busy ? 'still busy' : 'capped';
      await change(Math.max(10, Math.min(50, quiet - since)));
    }
  };

  // Watches where the next pointer press lands, so a click sent by position
  // through another tool (the extension, the pane) can be checked: S.hit is
  // 'ok' when it reached element i (or what labels it), else what it hit.
  // A press that lands elsewhere is stopped before the page sees it (its
  // pointer, mouse and click events), so a stale position does nothing.
  S.expect = (i) => {
    const el = S.els[i];
    S.hit = 'none';
    if (!el || !el.isConnected) return 'gone';
    const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    let block = false;
    const W = el.ownerDocument.defaultView || window;
    const cleanup = () => types.forEach((t) => W.removeEventListener(t, guardEvent, true));
    const guardEvent = (e) => {
      if (e.type === 'pointerdown') on(e);
      if (block) { e.preventDefault(); e.stopImmediatePropagation(); }
      if (e.type === 'click') cleanup();
    };
    const on = (e) => {
      const path = e.composedPath ? e.composedPath() : [e.target];
      const t = path[0] || e.target;
      // An element that ignores the pointer (pointer-events: none) passes the
      // press to what encloses it: that counts only inside the target's box.
      const r = shownRect(el);
      const inside = e.clientX >= r.left - 1 && e.clientX <= r.right + 1 && e.clientY >= r.top - 1 && e.clientY <= r.bottom + 1;
      // A hidden 0x0 input shown through its parent (a switch's track): a press on the track is on it.
      const own = el.getBoundingClientRect();
      const viaParent = own.width * own.height < 4 && inside && el.parentElement && path.includes(el.parentElement);
      const ok = path.includes(el) || viaParent || (inside && t && t.contains && t.contains(el)) || (el.labels && [...el.labels].some((l) => path.includes(l)));
      const what = t && t.tagName ? t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + (flat(t.innerText || '') ? ' "' + cut(flat(t.innerText), 50) + '"' : '') : '?';
      block = !ok;
      S.hit = ok ? 'ok' : what + ' at ' + Math.round(e.clientX) + ',' + Math.round(e.clientY) + ' (blocked)';
    };
    types.forEach((t) => W.addEventListener(t, guardEvent, true));
    setTimeout(cleanup, 3000);
    S.base();
    return 'armed';
  };

  // Something on screen says it is still working: aria-busy, a progress bar,
  // or a short "Loading…" text (Meta's audience dialog before its fields).
  let busyTick = 0;
  // Only what blocks the next step counts: inside the open modal when there
  // is one, on screen and not covered. A progress bar with a value (an
  // upload's percentage) runs on its own and doesn't hold steps back.
  const shownHere = (el) => {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && el.checkVisibility())) return false;
    const part = visiblePart(r, { x: 0, y: 0, clip: { l: 0, t: 0, r: innerWidth, b: innerHeight } });
    return !!part && !coverOf(el, part, { x: 0, y: 0, clip: { l: 0, t: 0, r: innerWidth, b: innerHeight } });
  };
  // The busy indicators shown now (for a step's baseline).
  let busyElsAt = 0, busyElsLast = [];
  S.busyEls = (fresh) => {
    // Walked at most every 100 ms while settling.
    if (!fresh && performance.now() - busyElsAt < 100) return busyElsLast;
    busyElsAt = performance.now();
    const scope = openModal() || document;
    const out = [];
    for (const el of scope.querySelectorAll('[aria-busy="true"],[role=progressbar]')) {
      if (el.getAttribute('role') === 'progressbar' && el.hasAttribute('aria-valuenow')) continue;
      if (shownHere(el)) out.push(el);
    }
    const found = document.evaluate(".//*[not(*)][string-length(normalize-space(.)) < 20][starts-with(normalize-space(.), 'Loading') or starts-with(normalize-space(.), 'Searching')]", scope, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < found.snapshotLength; i++) if (shownHere(found.snapshotItem(i))) out.push(found.snapshotItem(i));
    busyElsLast = out;
    return out;
  };
  S.busy = (fresh) => {
    const scope = openModal() || document;
    for (const el of scope.querySelectorAll('[aria-busy="true"],[role=progressbar]')) {
      if (el.getAttribute('role') === 'progressbar' && el.hasAttribute('aria-valuenow')) continue;
      if (shownHere(el)) return true;
    }
    // The text check walks the scope: at most every 100 ms.
    const now = performance.now();
    if (!fresh && now - busyTick < 100) return S.lastBusy || false;
    busyTick = now;
    S.lastBusy = false;
    const found = document.evaluate(".//*[not(*)][string-length(normalize-space(.)) < 20][starts-with(normalize-space(.), 'Loading') or starts-with(normalize-space(.), 'Searching')]", scope, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < found.snapshotLength; i++) {
      if (shownHere(found.snapshotItem(i))) { S.lastBusy = true; break; }
    }
    return S.lastBusy;
  };

  // Closes what is open (a dropdown, a menu) the way a person would: Escape
  // on the focused element, then focus moved away.
  // What is open: expanded controls, shown lists and menus, dialogs.
  // Popups open now: expanded controls, shown lists and menus, popovers.
  // Dialogs don't count: dismiss never closes one (YouTube's upload dialog
  // closes into a draft on Escape).
  const openThings = () => {
    let n = 0;
    for (const el of document.querySelectorAll('[aria-expanded="true"],[role=listbox],[role=menu],[popover],[role=dialog]:not([aria-modal="true"])')) {
      if (!el.checkVisibility()) continue;
      const r = el.getBoundingClientRect();
      if (r.height <= 0) continue;
      // A small non-modal dialog is a popup (Meta's "Post to"); a big one is a page's dialog.
      if (el.getAttribute('role') === 'dialog' && (el.tagName === 'DIALOG' || r.width * r.height > innerWidth * innerHeight * 0.4)) continue;
      n++;
    }
    return n;
  };
  S.openCount = openThings;
  S.dismiss = () => {
    const a = deepActive();
    for (const type of ['keydown', 'keyup']) (a || document.body).dispatchEvent(new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, composed: true }));
    if (a && a.blur) a.blur();
    return 'dismissed';
  };
  // Escape and blur first; a popup that closes only on a press elsewhere
  // (Meta's "Post to") gets one on the page's body, outside it.
  // 'ok' when something closed, 'no-effect' (a modal <dialog> wants a real Escape).
  S.dismissAll = async () => {
    const before = openThings();
    // Nothing open: no Escape, which would close the dialog it is in.
    if (!before) return 'ok';
    S.dismiss();
    await frame(); await frame();
    if (before && openThings() >= before) {
      const b = document.body;
      const base = { bubbles: true, cancelable: true, composed: true, clientX: 1, clientY: innerHeight - 1, view: window, button: 0 };
      b.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 }));
      b.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
      b.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      b.dispatchEvent(new MouseEvent('mouseup', base));
      b.dispatchEvent(new MouseEvent('click', base));
      await frame(); await frame();
    }
    return openThings() < before ? 'ok' : 'no-effect';
  };

  // ---- Acting inside the page (through the extension or the pane) ----------
  //
  // A round trip through the extension costs ~160 ms and an action ~1 s, so
  // runs of steps that need no real input execute here, back to back, each
  // checked: a synthetic pointer sequence for clicks, the browser's own
  // insertText for typing (editors treat it as typing), a typeahead pick.
  // Uploads and the final Post/Schedule click stay real input (the mod's).

  // Just before a real click at (x, y) on element i: stop the batch if the
  // element moved or something covers it, so no click lands on a stale spot.
  S.guard = (i, x, y) => {
    S.base();
    const el = S.els[i];
    if (!el || !el.isConnected) throw new Error('MOVED: gone');
    const box = frameBox(el.ownerDocument);
    const part = visiblePart(shownRect(el), box);
    if (!part) throw new Error('MOVED: off screen');
    const cx = (part.l + part.r) / 2, cy = (part.t + part.b) / 2;
    if (Math.abs(cx - x) > 3 || Math.abs(cy - y) > 3) throw new Error('MOVED: now at ' + Math.round(cx) + ',' + Math.round(cy));
    if (coverOf(el, part, box)) throw new Error('MOVED: covered');
    return 'ok';
  };

  // The element a target names: {index} from the last read, or {role, name}
  // matched as the mod does (controls first; exact name or id, then prefix, then part).
  // Matches a name against [name, id, value] candidates: exact case first,
  // then exact ignoring case, then a prefix, then a part. Two different names
  // that both match only by ignoring case ("Acme", "acme") are
  // ambiguous: refused, not guessed.
  const matchName = (cands, wantRaw, upTo) => {
    const want = flat(wantRaw || '');
    const lw = want.toLowerCase();
    const tiers = [
      (c) => c.name === want || c.id === want,
      (c) => c.name.toLowerCase() === lw || c.id.toLowerCase() === lw,
      (c) => c.name.startsWith(want),
      (c) => c.name.toLowerCase().startsWith(lw),
      (c) => c.name.includes(want),
      (c) => c.name.toLowerCase().includes(lw) || c.value.toLowerCase() === lw,
    ];
    for (let t = 0; t < (upTo || tiers.length); t++) {
      const hits = cands.filter(tiers[t]);
      if (!hits.length) continue;
      const names = [...new Set(hits.map((c) => c.name))];
      if (t % 2 === 1 && names.length > 1) return { ambiguous: names.slice(0, 5) };
      // The same exact name on two elements (calendar days "8"): refused too.
      if (t < 2 && hits.length > 1 && new Set(hits.map((c) => c.el || c.row)).size > 1) return { ambiguous: [names[0] + ' (' + hits.length + ' of them: use a ref)'] };
      return { hit: hits[0] };
    }
    return {};
  };
  const NON_CONTROL = ['heading', 'text', 'alert', 'dialog'];

  // A control found anywhere in the document, scrolled into view inside the
  // panel that holds it: targets in panels that scroll on their own (YouTube's
  // upload dialog, the Reel composer, a time list) are not on screen yet.
  const locateAny = (spec, upTo) => {
    const cands = [];
    const scan = (root) => {
      for (const el of root.querySelectorAll('*')) {
        let role = roleOf(el);
        if (role === 'button?') role = 'button';
        if (role && (!spec.role || role === spec.role) && !NON_CONTROL.includes(role) && el.checkVisibility()) {
          cands.push({ el, name: flat(nameOf(el, role)), id: idOf(el), value: '' });
        }
        if (el.shadowRoot) scan(el.shadowRoot);
      }
    };
    scan(openModal() || document);
    const m = matchName(cands, spec.name, upTo);
    if (!m.hit) return m.ambiguous ? m : null;
    m.hit.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    return m.hit.el;
  };

  // onScreen: only what a read lists (the cheap check while waiting).
  // An exact name anywhere (scrolled into view) wins over a near one on
  // screen: "Next" below the fold over "Next steps" in view.
  S.locate = (spec, onScreen) => {
    if (spec && typeof spec.index === 'number') {
      const el = S.els[spec.index];
      if (!spec.role && !spec.name) return el && el.isConnected ? el : null;
      if (el && el.isConnected) {
        let role = roleOf(el);
        if (role === 'button?') role = 'button';
        if (role === spec.role && flat(nameOf(el, role)) === flat(spec.name)) return el;
      }
    }
    const snap = S.snapshot(150, true);
    const toCand = (r) => ({ row: r, name: r[2] || '', id: r[4] || '', value: r[3] || '' });
    const byRole = snap.rows.filter((r) => !spec.role || r[1] === spec.role).map(toCand);
    const pools = spec.role ? [byRole] : [byRole.filter((c) => !NON_CONTROL.includes(c.row[1])), byRole];
    for (const upTo of [2, undefined]) {
      for (const pool of pools) {
        const m = matchName(pool, spec.name, upTo);
        if (m.ambiguous) { S.lastAmbiguous = m.ambiguous; return null; }
        if (m.hit) return snap.els[m.hit.row[0]];
      }
      if (onScreen) continue;
      const any = locateAny(spec, upTo);
      if (any && any.ambiguous) { S.lastAmbiguous = any.ambiguous; return null; }
      if (any) return any;
    }
    return null;
  };

  // For the mod: bring a target that isn't on screen into view (see locateAny).
  S.reveal = (spec) => {
    const el = locateAny(spec);
    return el && !el.ambiguous ? 'revealed' : el && el.ambiguous ? 'ambiguous: ' + el.ambiguous.join(' | ') : 'none';
  };

  // Checks again on each change (at most once per 16 ms), not on a timer.
  // gap: the least time between checks (a check that reads the page costs).
  S.waitFor = async (fn, ms, gap) => {
    const t0 = performance.now();
    const least = gap || 16;
    for (;;) {
      const v = fn();
      if (v) return v;
      const left = ms - (performance.now() - t0);
      if (left <= 0) return null;
      const t = performance.now();
      await change(Math.min(left, 100));
      const spent = performance.now() - t;
      if (spent < least) await sleep(Math.min(least - spent, Math.max(0, ms - (performance.now() - t0))));
    }
  };

  // What a click can change: DOM, address, focus, the element's own state.
  // f: the focus before a press; the target taking focus is not an effect.
  const focusKey = () => { const a = deepActive(); return a ? a.tagName + '#' + a.id : ''; };
  // Fields' values: a click that only sets one (a calendar day into a date
  // field) changes no DOM, but it did something.
  const values = () => {
    let h = 0;
    for (const e of document.querySelectorAll('input,textarea,select')) {
      const v = e.type === 'checkbox' || e.type === 'radio' ? (e.checked ? '1' : '0') : e.value || '';
      for (let k = 0; k < v.length; k++) h = (h * 31 + v.charCodeAt(k)) | 0;
      h = (h * 31 + 7) | 0;
    }
    return h;
  };
  const signature = (el, f) => {
    const a = deepActive();
    return [S.last, location.href, values(), f !== undefined && a && (a === el || el.contains(a)) ? f : a ? a.tagName + '#' + a.id : '', el.isConnected, el.checked,
      el.getAttribute('aria-expanded'), el.getAttribute('aria-checked'), el.getAttribute('aria-selected'), el.getAttribute('aria-pressed')].join('|');
  };

  // A synthetic click: the pointer and mouse sequence at the element's
  // visible center, then click(). 'no-effect' when nothing changed, so the
  // mod can fall back to a real click.
  S.press = async (el) => {
    const doc = el.ownerDocument, W = doc.defaultView;
    let box = frameBox(doc);
    let part = visiblePart(shownRect(el), box);
    if (!part) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      box = frameBox(doc);
      part = visiblePart(shownRect(el), box);
      if (!part) return 'offscreen';
    }
    const cover = coverOf(el, part, box);
    if (cover) return 'covered by ' + describe(cover);
    const x = (part.l + part.r) / 2 - box.x, y = (part.t + part.b) / 2 - box.y;
    // The events go where a real pointer would: the innermost element under
    // it (a handler on an inner span), as long as it is inside the target.
    const root = el.getRootNode();
    const under = (root.elementFromPoint ? root : doc).elementFromPoint(x, y);
    const t = under && (under === el || el.contains(under)) ? under : el;
    const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: W, button: 0 };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    t.dispatchEvent(new W.PointerEvent('pointerover', ptr));
    t.dispatchEvent(new W.MouseEvent('mouseover', base));
    // Judged from here: hover effects don't count as the click's, nor does the focus it gives.
    const f0 = focusKey();
    const before = signature(el, f0);
    t.dispatchEvent(new W.PointerEvent('pointerdown', { ...ptr, buttons: 1, pressure: 0.5 }));
    // A page that cancels mousedown keeps focus where it is (a typeahead's list stays open).
    const focusIt = t.dispatchEvent(new W.MouseEvent('mousedown', { ...base, buttons: 1 }));
    if (focusIt && el.focus && deepActive() !== el && !el.contains(deepActive())) el.focus({ preventScroll: true });
    t.dispatchEvent(new W.PointerEvent('pointerup', ptr));
    t.dispatchEvent(new W.MouseEvent('mouseup', base));
    if (t.click) t.click(); else t.dispatchEvent(new W.MouseEvent('click', base));
    const t0 = performance.now();
    while (performance.now() - t0 < 300) {
      if (signature(el, f0) !== before) return 'ok';
      await sleep(25);
    }
    return signature(el, f0) !== before ? 'ok' : 'no-effect';
  };
  const describe = (n) => {
    const role = roleOf(n);
    const name = role && role !== 'button?' ? nameOf(n, role) : flat(n.innerText || '');
    // What covers it is often inside a toast or banner: name that.
    const box = n.closest && n.closest('[role=alert],[role=status],[role=dialog],[role=alertdialog],[aria-live]');
    const where = box && box !== n ? ' in ' + (box.getAttribute('role') || 'a notice') + ' "' + cut(flat(box.innerText || ''), 60) + '"' : '';
    return (role && role !== 'button?' ? role : (n.tagName || '').toLowerCase()) + (name ? ' "' + cut(name, 50) + '"' : '') + where;
  };

  // What a field shows now, against what was typed: 'ok', or what it shows.
  // A rich editor's paragraphs and spaces are compared flattened; numbers by value.
  S.checkText = (i, text, clear) => {
    const el = i >= 0 ? S.els[i] : deepActive();
    if (!el || !el.isConnected) return 'ok';
    S.noteTyped(el, text, clear);
    const field = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    let shows = field ? el.value : (el.innerText || '');
    if (!shows && el.getAttribute) shows = el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow') || '';
    const a = flat(shows), b = flat(text);
    if (a && b && !isNaN(a) && !isNaN(b) && Number(a) === Number(b)) return 'ok';
    if (clear ? a === b : a.includes(b)) return 'ok';
    return 'shows "' + cut(a, 80) + '"';
  };

  // What a field shows, flattened.
  const shownText = (el) => flat(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value : el.tagName === 'SELECT' ? (el.selectedOptions[0] ? el.selectedOptions[0].text : '') : el.innerText || '');
  const sameText = (shows, text, clear) => {
    const a = shows.normalize(), b = flat(text).normalize();
    if (clear ? a === b : a.includes(b)) return true;
    // Reformatted by the page: "5" as "5.00", a phone number with its spaces.
    if (a && b && !isNaN(a) && !isNaN(b) && Number(a) === Number(b)) return true;
    const da = a.replace(/\D/g, ''), db = b.replace(/\D/g, '');
    return clear && db.length >= 6 && da === db && !/[a-z]/i.test(b);
  };
  // Everything a field can be said to show: its text, and for a spin field
  // the value it keeps in ARIA (Meta's hours, minutes and AM/PM).
  const shownAll = (el) => [shownText(el), flat(el.getAttribute('aria-valuetext') || ''), flat(el.getAttribute('aria-valuenow') || '')].filter((v, k) => v || k === 0);
  const showsText = (el, text, clear) => shownAll(el).some((v) => sameText(v, text, clear));
  // After a repair: does the field named by spec show the text?
  S.verifyTyped = (spec, text, clear) => {
    const el = S.locate(spec);
    if (!el) return 'missing';
    return showsText(el, text, clear) ? 'ok' : 'shows "' + cut(shownText(el), 80) + '"';
  };
  // Every field typed into, by element (a field named by its placeholder is
  // renamed by the typing): text and whether it replaced the old text.
  S.typed = new Map();
  S.noteTyped = (el, text, clear) => { if (el && text) S.typed.set(el, { text, clear }); };
  // At the end of a run: each [spec, text, clear] still shows its text?
  // A field typed into earlier is checked as that element; one gone from the
  // page is looked up by its spec. Returns the problems: [i, what it shows].
  S.recheckTyped = (list) => {
    const out = [];
    list.forEach(([spec, text, clear], i) => {
      const named = spec ? S.locate(spec) : null;
      const typedHere = [...S.typed].filter(([e, v]) => v.text === text && e.isConnected).map(([e]) => e);
      let el = typedHere.includes(named) ? named : typedHere.length === 1 ? typedHere[0] : typedHere.length ? typedHere[typedHere.length - 1] : named;
      if (!el) { out.push([i, 'gone']); return; }
      const shows = shownText(el);
      // A dropdown's choice may be longer than what was asked ("2:00" chose "2:00 PM").
      const ok = el.tagName === 'SELECT' ? shows.toLowerCase().includes(flat(text).toLowerCase()) : showsText(el, text, clear);
      if (!ok) out.push([i, 'shows "' + cut(shows, 80) + '"']);
    });
    return JSON.stringify(out);
  };

  // A field the page script must not type into: rich editors (contenteditable,
  // Lexical, Draft) keep their own model and may drop text typed this way,
  // and spin fields step by keys.
  const needsRealTyping = (el) =>
    el.isContentEditable || !!el.closest('[contenteditable=""],[contenteditable=true],[data-lexical-editor]') ||
    el.getAttribute('role') === 'spinbutton';

  // Typing with the browser's insertText command (input events editors accept),
  // over the old text when clear. 'failed' when the text did not land.
  S.insert = async (el, text, clear) => {
    if (deepActive() !== el && el.focus) el.focus({ preventScroll: true });
    const doc = el.ownerDocument;
    const field = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    try {
      if (field) {
        if (clear) el.select(); else el.setSelectionRange(el.value.length, el.value.length);
      } else if (el.isContentEditable) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        if (!clear) range.collapse(false);
        const sel = doc.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) {}
    const ok = text ? doc.execCommand('insertText', false, text) : doc.execCommand('delete');
    await sleep(0);
    const now = field ? el.value : el.innerText || '';
    const want = flat(text).slice(0, 30);
    return ok && (!want || flat(now).includes(want)) ? 'ok' : 'failed';
  };

  // The option a typeahead shows for item: exact name or id (a country code)
  // first, then a name starting with it; options over other clickable rows.
  // The list a typeahead field controls (aria-controls/aria-owns), else the
  // one visible listbox: its option names, and the one matching an item
  // (exact name or id, then a name starting with it).
  const listShown = (field) => {
    let root = null;
    const id = field.getAttribute('aria-controls') || field.getAttribute('aria-owns');
    if (id) root = (field.getRootNode().getElementById ? field.getRootNode().getElementById(id) : null) || document.getElementById(id);
    if (!root) {
      const boxes = [...document.querySelectorAll('[role=listbox]')].filter((b) => b.checkVisibility() && b.getBoundingClientRect().height > 0);
      if (boxes.length === 1) root = boxes[0];
    }
    const opts = root ? [...root.querySelectorAll('[role=option],[role=menuitem],[role=menuitemcheckbox],[role=treeitem]')].filter((o) => o.checkVisibility()) : [];
    const name = (o) => flat(o.getAttribute('aria-label') || o.innerText || '').toLowerCase();
    return {
      root,
      names: opts.map(name).join('|'),
      hit: (item) => {
        const want = flat(item).toLowerCase();
        return opts.find((o) => name(o) === want || idOf(o).toLowerCase() === want) || opts.find((o) => name(o).startsWith(want)) || null;
      },
    };
  };

  const optionFor = (item, field) => {
    const want = flat(item).toLowerCase();
    const snap = S.snapshot(150, true);
    const rows = snap.rows.filter((r) => snap.els[r[0]] !== field && !(r[9] || '').includes('disabled'));
    const roles = ['option', 'menuitem', 'checkbox', 'radio', 'cell', 'link', 'button'];
    const label = (r) => (r[2] || '').toLowerCase();
    for (const match of [(r) => label(r) === want || (r[4] || '').toLowerCase() === want, (r) => label(r).startsWith(want)]) {
      for (const role of roles) {
        const hit = rows.find((r) => r[1] === role && match(r));
        if (hit) return snap.els[hit[0]];
      }
    }
    return null;
  };

  // Runs steps here, back to back: {op: click|type|pick|wait_for|expect|dismiss|scroll_to}.
  // Stops at the first that fails, with why; progress goes to sessionStorage
  // so a step that navigated away can be counted as done.
  // Text shown in another case only by CSS (text-transform): it is there as written.
  const styledAs = (want) => {
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const p = n.parentElement;
      if (!p || !flat(n.data).includes(want)) continue;
      if (getComputedStyle(p).textTransform !== 'none' && p.checkVisibility()) return true;
    }
    return false;
  };

  // The run's progress and its result go to sessionStorage under the run's
  // id, with this document's start time: when the mod loses the answer (a
  // step navigated, or the extension timed out on a long wait), it can tell
  // a step that left the page from one still running here.
  S.run = async (steps, quiet, cap, id) => {
    const ms = [];
    const details = {};
    const doc = String(performance.timeOrigin);
    const save = (v) => { try { sessionStorage.setItem('snaprun-run', JSON.stringify({ id, doc, ...v })); } catch (e) {} };
    const mark = (i, phase) => save({ i, phase, op: steps[i] && steps[i].op });
    const end = (r) => {
      if (r.why) r.why = cut(r.why, 200);
      for (const d of Object.values(r.details || {})) {
        d.missedNames = d.missed.map((m) => m.split(':')[0]);
        if (d.missed.length > 6) d.missed = [...d.missed.slice(0, 6).map((m) => cut(m, 70)), '…and ' + (d.missed.length - 6) + ' more'];
        else d.missed = d.missed.map((m) => cut(m, 70));
      }
      save({ i: r.done, phase: 'end', res: r });
      return r;
    };
    let i = 0;
    try {
    for (; i < steps.length; i++) {
      const st = steps[i];
      const t0 = performance.now();
      mark(i, 'start');
      S.base();
      let res = 'ok';
      let detail;
      S.lastAmbiguous = null;
      // On screen first (cheap, checked as the page changes), then anywhere once.
      const find = async (spec) => {
        let v = S.locate(spec);
        if (!v && !S.lastAmbiguous) v = await S.waitFor(() => S.locate(spec, true) || (S.lastAmbiguous ? 'AMBIG' : null), 3000, 120);
        if (!v && !S.lastAmbiguous) v = S.locate(spec);
        return v === 'AMBIG' ? null : v;
      };
      if (st.op === 'click') {
        const el = await find(st.target);
        res = el ? await S.press(el) : 'missing';
      } else if (st.op === 'type') {
        const el = st.target ? await find(st.target) : deepActive();
        if (!el) res = 'missing';
        else if (el.tagName === 'SELECT') {
          // A native dropdown: choose the option (typing would go to whatever had focus).
          const c = chooseIn(el, st.text || '');
          res = c.error ? 'no-option: ' + c.error : 'ok';
          if (!c.error) S.noteTyped(el, st.text || '', true);
        } else if (needsRealTyping(el)) res = 'needs-real';
        else {
          res = await S.insert(el, st.text || '', st.clear !== false);
          // The app's own model may undo it a frame later: read it back.
          if (res === 'ok') {
            await frame();
            const shown = shownText(el);
            if (st.clear !== false ? shown !== flat(st.text || '') : !shown.includes(flat(st.text || ''))) res = 'failed';
            else S.noteTyped(el, st.text || '', st.clear !== false);
          }
        }
      } else if (st.op === 'pick') {
        const picked = [], missed = [];
        let field = null;
        for (const item of st.items || []) {
          if (!field || !field.isConnected) field = await find(st.target);
          if (!field) { res = 'missing'; break; }
          if (deepActive() !== field) await S.press(field);
          const before = listShown(field).names;
          const typedAt = performance.now();
          const typed = await S.insert(field, item, true);
          if (typed !== 'ok') { res = 'type-failed'; break; }
          // The matching option, or 'none' once fresh results have stood
          // still for 300 ms without one (or 1.5 s passed with no change).
          let names = before, stillSince = performance.now();
          const opt = await S.waitFor(() => {
            if (S.busy()) return null;
            const shown = listShown(field);
            const hit = shown.root ? shown.hit(item) : optionFor(item, field);
            if (hit) return hit;
            if (shown.names !== names) { names = shown.names; stillSince = performance.now(); }
            const now = performance.now();
            if ((names !== before && now - stillSince > 300) || now - typedAt > 1500 + (names === before ? 0 : 1500)) return 'none';
            return null;
          }, 5000);
          if (!opt || opt === 'none') { missed.push(item + ': no option' + (names ? ' (shown: ' + names.split('|').slice(0, 4).join(', ') + ')' : '')); continue; }
          const pressed = await S.press(opt);
          if (pressed !== 'ok') { missed.push(item + ': ' + pressed); continue; }
          picked.push(item);
          await S.settle(quiet, 1500);
        }
        // An item with no option leaves its text in the field: clear it.
        if (field && field.isConnected && missed.length && flat(field.value || '')) { await S.insert(field, '', true); }
        detail = { picked: picked.length, missed };
        if (res === 'ok' && picked.length === 0 && missed.length) res = 'no-pick';
      } else if (st.op === 'wait_for' || st.op === 'expect') {
        // Case counts: "Post to Acme" is not "Post to acme"; but text styled
        // uppercase ("SCHEDULE LATER") is still "Schedule later" in the page.
        const want = flat(st.text || '');
        const lw = want.toLowerCase();
        // The page's text, or an element's name ("Uploaded cover image" is a button's label).
        let namesAt = 0;
        const seen = await S.waitFor(() => {
          const shown = flat(document.body ? document.body.innerText : '');
          if (shown.includes(want)) return true;
          const now = performance.now();
          if (now - namesAt < 300) return false;
          namesAt = now;
          if (shown.toLowerCase().includes(lw) && styledAs(want)) return true;
          return S.snapshot(150, true).rows.some((r) => (r[2] || '').includes(want) || (r[3] || '').includes(want));
        }, st.op === 'expect' ? 1000 : st.timeout || 8000);
        res = seen ? 'ok' : 'not-shown';
      } else if (st.op === 'key') {
        // A synthetic key on the focused element; 'no-effect' sends the mod to a real key press.
        const el = deepActive() || document.body;
        const KEYS = { return: ['Enter', 13], enter: ['Enter', 13], tab: ['Tab', 9], escape: ['Escape', 27], up: ['ArrowUp', 38], down: ['ArrowDown', 40],
          left: ['ArrowLeft', 37], right: ['ArrowRight', 39], space: [' ', 32], home: ['Home', 36], end: ['End', 35], page_up: ['PageUp', 33], page_down: ['PageDown', 34] };
        const k = KEYS[(st.name || '').toLowerCase()];
        if (!k) res = 'no-effect';
        else {
          const before = signature(el);
          const W = el.ownerDocument.defaultView;
          const init = { key: k[0], code: k[0] === ' ' ? 'Space' : k[0], keyCode: k[1], which: k[1], bubbles: true, cancelable: true, composed: true };
          el.dispatchEvent(new W.KeyboardEvent('keydown', init));
          el.dispatchEvent(new W.KeyboardEvent('keyup', init));
          // Judged after the page reacted, so a key that worked is never sent twice.
          await S.settle(quiet, 600);
          res = signature(el) !== before ? 'ok' : 'no-effect';
        }
      } else if (st.op === 'dismiss') {
        res = await S.dismissAll();
      } else if (st.op === 'scroll_to') {
        const f = await S.scrollUntil(st.text || '', true, -1, true);
        res = f === 'none' ? 'not-found' : f === 'cap' ? 'not-found (still scrolling after 20 s)' : 'ok';
      } else {
        res = 'unknown-op';
      }
      if (detail) details[i] = detail;
      if (res === 'missing' && S.lastAmbiguous) res = 'ambiguous: ' + S.lastAmbiguous.join(' | ');
      if (res !== 'ok') return end({ done: i, failed: i, why: res, ms, details });
      if (st.op !== 'wait_for' && st.op !== 'expect') await S.settle(quiet, cap);
      ms.push(Math.round(performance.now() - t0));
      mark(i, 'done');
    }
    } catch (e) {
      return end({ done: i, failed: i, why: 'error: ' + cut(String(e && e.message || e), 120), ms, details });
    }
    return end({ done: steps.length, ms, details });
  };

  // Uploads: clear old marks, and with no button to click, mark the file
  // input whose accept fits the file (a video into the video input, an image
  // into the cover input). Returns 'marked' or 'none'.
  const fits = (input, name) => {
    const acc = (input.accept || '').toLowerCase().split(',').map((a) => a.trim()).filter(Boolean);
    if (!acc.length) return true;
    const ext = '.' + (name.split('.').pop() || '').toLowerCase();
    const kind = /\.(mp4|mov|m4v|webm|avi|mkv)$/.test(ext) ? 'video/' : /\.(jpe?g|png|gif|webp|heic|avif|bmp)$/.test(ext) ? 'image/' : /\.(mp3|wav|m4a|aac|ogg)$/.test(ext) ? 'audio/' : '';
    return acc.some((a) => a === ext || (kind && (a === kind + '*' || a.startsWith(kind))));
  };
  // Before an upload button is pressed: catch the file input instead of
  // letting the OS file picker open, whichever way the page opens it: the
  // input's click() or showPicker(), a click a label passes to the input, or
  // the File System Access picker (answered with a stand-in input).
  S.armUpload = () => {
    S.clearUploadMarks();
    const catchIt = (input) => {
      window.__snaprunCatch = false;
      input.setAttribute('aria-label', 'snaprun-upload');
      if (!input.isConnected) { input.style.display = 'none'; document.body.appendChild(input); }
    };
    if (!window.__snaprunArmed) {
      const orig = HTMLInputElement.prototype.click;
      const pick = HTMLInputElement.prototype.showPicker;
      HTMLInputElement.prototype.click = function () { if (this.type === 'file' && window.__snaprunCatch) return catchIt(this); return orig.call(this); };
      if (pick) HTMLInputElement.prototype.showPicker = function () { if (this.type === 'file' && window.__snaprunCatch) return catchIt(this); return pick.call(this); };
      document.addEventListener('click', (e) => {
        const t = e.composedPath ? e.composedPath()[0] : e.target;
        if (window.__snaprunCatch && t && t.tagName === 'INPUT' && t.type === 'file') { e.preventDefault(); catchIt(t); }
      }, true);
      if (window.showOpenFilePicker) {
        const fsPick = window.showOpenFilePicker;
        window.showOpenFilePicker = function (opts) {
          if (!window.__snaprunCatch) return fsPick.apply(this, arguments);
          const input = document.createElement('input');
          input.type = 'file';
          if (opts && opts.multiple) input.multiple = true;
          const acc = ((opts && opts.types) || []).flatMap((t) => Object.entries(t.accept || {}).flatMap(([mime, exts]) => [mime, ...[].concat(exts)]));
          if (acc.length) input.accept = acc.join(',');
          catchIt(input);
          return new Promise((resolve) => input.addEventListener('change', () => resolve([...input.files].map((f) => ({
            kind: 'file', name: f.name, getFile: async () => f, isSameEntry: async () => false,
            queryPermission: async () => 'granted', requestPermission: async () => 'granted',
          }))), { once: true }));
        };
      }
      window.__snaprunArmed = true;
    }
    window.__snaprunCatch = true;
    return 'armed';
  };
  S.disarmUpload = () => { window.__snaprunCatch = false; return 'disarmed'; };

  // The file input an upload button stands for, found without clicking:
  // 'direct', the button itself, its label, an input inside it or one laid
  // over it (transparent, as TikTok's cover button has); 'near', the one
  // input fitting the file in the closest box around the button.
  S.fileInputFor = (i, fileName, stage) => {
    const el = S.els[i];
    if (!el || !el.isConnected) return 'none';
    const isFile = (n) => n && n.tagName === 'INPUT' && n.type === 'file';
    const mark = (f) => { S.clearUploadMarks(); f.setAttribute('aria-label', 'snaprun-upload'); return 'caught'; };
    if (stage === 'direct') {
      if (isFile(el)) return mark(el);
      if (el.control && isFile(el.control)) return mark(el.control);
      const lab = el.closest && el.closest('label');
      if (lab && isFile(lab.control)) return mark(lab.control);
      const inner = el.querySelector && el.querySelector('input[type=file]');
      if (inner) return mark(inner);
      const r = shownRect(el);
      const doc = el.ownerDocument;
      for (const n of doc.elementsFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)) {
        if (isFile(n)) return mark(n);
        if (n.tagName === 'LABEL' && isFile(n.control)) return mark(n.control);
      }
      return 'none';
    }
    for (let p = el.parentElement, k = 0; p && k < 8; p = p.parentElement, k++) {
      const fit = [...p.querySelectorAll('input[type=file]')].filter((f) => fits(f, fileName));
      if (fit.length === 1) return mark(fit[0]);
      if (fit.length > 1) return 'none';
    }
    return 'none';
  };

  S.clearUploadMarks = () => document.querySelectorAll('input[aria-label="snaprun-upload"]').forEach((i) => i.removeAttribute('aria-label'));
  S.markUpload = (fileName) => {
    S.clearUploadMarks();
    const inputs = [...document.querySelectorAll('input[type=file]')];
    const input = inputs.find((i) => fits(i, fileName)) || (inputs.length === 1 ? inputs[0] : null);
    if (!input) return 'none';
    input.setAttribute('aria-label', 'snaprun-upload');
    return 'marked';
  };

  // Settle state: ms since the last DOM change or scroll, finite animations running, busy.
  // Only animations on screen count (inside the open modal when there is
  // one), and none from `skip` (running before the step).
  S.quiet = (skip, busySkip) => {
    let anim = 0;
    const modal = openModal();
    for (const a of document.getAnimations()) {
      if (a.playState !== 'running' || (skip && skip.has(a))) continue;
      const timing = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
      if (timing && timing.iterations === Infinity) continue;
      const t = a.effect && a.effect.target;
      if (t && t.getBoundingClientRect) {
        if (modal && !modal.contains(t)) continue;
        const r = t.getBoundingClientRect();
        if (r.width * r.height === 0 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
      }
      anim++;
    }
    return [performance.now() - S.last, anim, (busySkip ? S.busyEls().some((e) => !busySkip.has(e)) : S.busy()) ? 1 : 0];
  };
})()
