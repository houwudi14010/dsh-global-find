/**
 * Find bar for the whole frame.
 *
 * Ctrl+F / Cmd+F opens it. In "All" scope every mounted panel is searched at
 * once — the sidebar, the conversation, the right bar, hidden tabs — and each
 * result carries the name of the area it belongs to. In "Chat" scope only the
 * transcript is searched.
 *
 * Long transcripts load their history in pages. Before searching, the bar walks
 * the conversation's own "load earlier" control so content that sits above the
 * loaded window becomes searchable without the reader having to scroll up
 * first; the original scroll position is restored afterwards.
 *
 * Matches are painted with the CSS Custom Highlight API, so the React tree is
 * never mutated.
 */
window.__ModuleLoader__.load({
  id: 'dsh-global-find',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const SLOT = 'shell.overlay';
    const ENTRY_ID = 'global-find';
    const HL_ALL = 'dgf-all';
    const HL_ACTIVE = 'dgf-active';
    /* Past this many ranges a full repaint no longer lands inside one frame on a
     * long transcript, so collection stops and the counter says so. */
    const MAX_MATCHES = 2000;
    /* Rows the result list renders at most; the counter still knows the total. */
    const MAX_ROWS = 200;
    /* One "load earlier" click per history page, bounded by both caps below. */
    const MAX_PAGES = 60;
    const PAGE_WAIT_MS = 12000;
    const LOAD_BUDGET_MS = 30000;
    const SNIPPET_RADIUS = 42;
    const SKIP_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    ]);

    /* ------------------------------------------------------------------ *
     * strings
     * ------------------------------------------------------------------ */
    const FALLBACK = {
      zh: {
        title: '界面内查找',
        placeholder: '在当前界面查找…',
        next: '下一个',
        prev: '上一个',
        close: '关闭',
        empty: '无匹配',
        scopeAllShort: '全部',
        scopeChatShort: '对话',
        scopeChatMissing: '没找到对话区，已改为整页查找',
        caseSensitive: '区分大小写',
        hiddenHit: '这处命中在未显示的区域',
        backToChat: '回到对话',
        noBinding: '快捷键未绑定，可在设置 → 快捷键里指定',
        searching: '正在查找…',
        listToggle: '结果列表',
        listMore: '列表只显示前 {shown} 条，共 {total} 条',
        loadingOlder: '正在加载更早的对话 · 第 {pages} 页',
        loadDone: '已加载全部历史（{pages} 页）',
        loadCapped: '加载到上限（{pages} 页），更早的内容未纳入',
        zoneChat: '对话',
        zoneSidebar: '侧栏',
        zoneRightbar: '右侧栏',
        zoneMain: '主区',
        zoneOther: '其它区域',
        rowHint: '单击选中，双击跳到这一处',
        jumped: '已跳到第 {index} 条（{where} · 位移 {delta}）',
        portYes: '滚动容器',
        portNo: '无滚动容器',
      },
      en: {
        title: 'Find in page',
        placeholder: 'Find in this interface…',
        next: 'Next',
        prev: 'Previous',
        close: 'Close',
        empty: 'No matches',
        scopeAllShort: 'All',
        scopeChatShort: 'Chat',
        scopeChatMissing: 'No conversation area found — searching the whole page instead',
        caseSensitive: 'Match case',
        hiddenHit: 'This match sits in an area that is not shown',
        backToChat: 'Back to chat',
        noBinding: 'No shortcut bound — assign one in Settings → Shortcuts',
        searching: 'Searching…',
        listToggle: 'Result list',
        listMore: 'Showing the first {shown} of {total} matches',
        loadingOlder: 'Loading earlier history · page {pages}',
        loadDone: 'All history loaded ({pages} pages)',
        loadCapped: 'Stopped at the page cap ({pages}); older content is not included',
        zoneChat: 'Chat',
        zoneSidebar: 'Sidebar',
        zoneRightbar: 'Right bar',
        zoneMain: 'Main',
        zoneOther: 'Elsewhere',
        rowHint: 'Click to select, double-click to jump',
        jumped: 'Jumped to match {index} ({where}, moved {delta})',
        portYes: 'scroll container',
        portNo: 'no scroll container',
      },
    };

    let translate = null;
    const t = (key, vars) => {
      let text;
      if (translate) {
        const bound = translate(key);
        if (typeof bound === 'string' && bound !== '') text = bound;
      }
      if (text === undefined) {
        const zh = FALLBACK.zh[key];
        text = zh === undefined ? key : zh;
      }
      if (vars) {
        Object.keys(vars).forEach((name) => {
          text = text.split('{' + name + '}').join(String(vars[name]));
        });
      }
      return text;
    };

    /* ------------------------------------------------------------------ *
     * shared bar state
     * ------------------------------------------------------------------ */
    const shared = { open: false, signal: 0, bound: true };
    const listeners = new Set();
    const remembered = { query: '', scope: 'all', caseSensitive: false };

    function patch(next) {
      Object.keys(next).forEach((key) => { shared[key] = next[key]; });
      const snapshot = Object.assign({}, shared);
      listeners.forEach((listener) => { listener(snapshot); });
    }

    function openBar() {
      patch({ open: true, signal: shared.signal + 1 });
    }

    function closeBar() {
      patch({ open: false });
    }

    /* ------------------------------------------------------------------ *
     * layout probes
     * ------------------------------------------------------------------ */
    /* The overlay layer is a direct child of the frame root, which lets us read
     * the frame without guessing at class names. */
    function frameRoot() {
      const layer = document.querySelector('[data-shell-overlay]');
      return layer === null ? null : layer.parentElement;
    }

    /* The transcript column is marked by the chat view itself. */
    function chatColumn() {
      const column = document.querySelector('[data-chat-flow]');
      if (column !== null) return column;
      return null;
    }

    /*
     * Find the box that actually scrolls this element. Several nested ancestors
     * can overflow; the transcript one is the nearest ancestor that contains the
     * chat flow, otherwise the one with the largest scroll range. Picking an inner
     * clipped wrapper (some cards clip) is what makes a write look like a no-op.
     */
    function scrollportOf(element) {
      const candidates = [];
      let node = element === null ? null : element.parentElement;
      for (let depth = 0; node !== null && depth < 60; depth += 1, node = node.parentElement) {
        if (node === document.body || node === document.documentElement) break;
        const range = node.scrollHeight - node.clientHeight;
        if (range <= 8) continue;
        const overflow = window.getComputedStyle(node).overflowY;
        if (overflow === 'visible' || overflow === 'clip') continue;
        candidates.push({
          node: node,
          range: range,
          chat: node.querySelector('[data-chat-flow]') !== null,
        });
      }
      if (candidates.length === 0) return null;
      const chat = candidates.filter((entry) => entry.chat);
      if (chat.length > 0) return chat[0].node;
      candidates.sort((a, b) => b.range - a.range);
      return candidates[0].node;
    }

    /* Diagnostics for the jump note: which container answered, and how far it moved. */
    let lastJump = null;

    /* A stable name for the area a node lives in: containment first, then the
     * column geometry, then the nearest labelled ancestor. */
    function zoneOf(match) {
      if (match.zone !== undefined) return match.zone;
      const node = match.node;
      const element = node.parentElement;
      let label = null;
      let key = 'main';
      const column = chatColumn();
      if (column !== null && element !== null && column.contains(element)) {
        key = 'chat';
        label = t('zoneChat');
      } else {
        let rect = null;
        try {
          rect = match.range.getBoundingClientRect();
        } catch (error) {
          rect = null;
        }
        const columnRect = column === null ? null : column.getBoundingClientRect();
        if (rect !== null && columnRect !== null && rect.width + rect.height > 0) {
          const centre = rect.left + rect.width / 2;
          if (centre < columnRect.left - 2) {
            key = 'sidebar';
            label = t('zoneSidebar');
          } else if (centre > columnRect.right + 2) {
            key = 'rightbar';
            label = t('zoneRightbar');
          }
        }
        if (label === null) {
          const named = landmark(element);
          if (named !== null) {
            key = 'named:' + named;
            label = named;
          } else {
            key = 'main';
            label = t('zoneMain');
          }
        }
      }
      match.zone = { key: key, label: label };
      return match.zone;
    }

    function landmark(element) {
      let node = element;
      for (let depth = 0; node !== null && node !== document.body && depth < 16; depth += 1) {
        const aria = node.getAttribute === undefined ? null : node.getAttribute('aria-label');
        if (typeof aria === 'string' && aria.trim() !== '') return aria.trim().slice(0, 24);
        node = node.parentElement;
      }
      return null;
    }

    /* ------------------------------------------------------------------ *
     * text collection and matching
     * ------------------------------------------------------------------ */
    function collectTextNodes(root) {
      const nodes = [];
      if (root === null) return nodes;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(textNode) {
          const value = textNode.nodeValue;
          if (value === null || value.trim() === '') return NodeFilter.FILTER_REJECT;
          const parent = textNode.parentElement;
          if (parent === null) return NodeFilter.FILTER_REJECT;
          if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
          if (parent.isContentEditable) return NodeFilter.FILTER_REJECT;
          if (parent.closest('[data-dgf-ui]') !== null) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node);
      return nodes;
    }

    function findMatches(nodes, query, caseSensitive) {
      const matches = [];
      const needle = caseSensitive ? query : query.toLowerCase();
      for (let n = 0; n < nodes.length; n += 1) {
        const node = nodes[n];
        const text = node.nodeValue;
        if (text === null || text === '') continue;
        const haystack = caseSensitive ? text : text.toLowerCase();
        let from = haystack.indexOf(needle);
        while (from >= 0) {
          const range = document.createRange();
          range.setStart(node, from);
          range.setEnd(node, from + needle.length);
          matches.push({ node: node, start: from, end: from + needle.length, range: range });
          if (matches.length >= MAX_MATCHES + 1) return matches;
          from = haystack.indexOf(needle, from + needle.length);
        }
      }
      return matches;
    }

    function isHiddenNode(node) {
      const element = node.parentElement;
      if (element === null) return false;
      if (element.closest('[inert], [aria-hidden="true"]') !== null) return true;
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
      if (typeof element.checkVisibility === 'function') {
        try {
          if (!element.checkVisibility({
            checkVisibilityCSS: true,
            checkOpacity: false,
            contentVisibilityAuto: true,
            visibilityProperty: true,
          })) return true;
        } catch (error) {
          /* older signature — fall through to the rect check */
        }
      }
      const rects = element.getClientRects();
      return rects.length === 0;
    }

    /* ------------------------------------------------------------------ *
     * painting
     * ------------------------------------------------------------------ */
    const supportsHighlight = typeof window.Highlight === 'function'
      && typeof CSS !== 'undefined'
      && CSS !== null
      && typeof CSS.highlights !== 'undefined';

    function paint(matches, index) {
      if (!supportsHighlight) return;
      try {
        if (matches.length === 0) {
          CSS.highlights.delete(HL_ALL);
          CSS.highlights.delete(HL_ACTIVE);
          return;
        }
        const all = matches.slice(0, 300).map((match) => match.range);
        CSS.highlights.set(HL_ALL, new window.Highlight(...all));
        const active = matches[index];
        if (active === undefined) {
          CSS.highlights.delete(HL_ACTIVE);
        } else {
          try {
            CSS.highlights.set(HL_ACTIVE, new window.Highlight(active.range));
          } catch (error) {
            CSS.highlights.delete(HL_ACTIVE);
          }
        }
      } catch (error) {
        CSS.highlights.delete(HL_ALL);
        CSS.highlights.delete(HL_ACTIVE);
      }
    }

    function clearPaint() {
      if (!supportsHighlight) return;
      CSS.highlights.delete(HL_ALL);
      CSS.highlights.delete(HL_ACTIVE);
    }

    /*
     * While the transcript is following its tail it re-pins the view to the newest
     * message a frame after any programmatic scroll, which swallows scrollIntoView
     * without any error. A wheel event is what the chat's own scroll manager reads
     * as "the reader took over", so send one before moving anything.
     */
    function unpinFollow(element) {
      const port = scrollportOf(element);
      if (port === null) return null;
      const follows = port.closest('[data-chat-following-tail]') !== null
        || document.querySelector('[data-chat-following-tail]') !== null;
      if (!follows) return port;
      try {
        port.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }));
      } catch (error) {
        /* no WheelEvent in this runtime — the arithmetic below still runs */
      }
      return port;
    }

    function insidePort(port, element) {
      const rect = element.getBoundingClientRect();
      const frame = port.getBoundingClientRect();
      return rect.bottom > frame.top + 4 && rect.top < frame.bottom - 4;
    }

    function reveal(match) {
      const element = match.node.parentElement;
      if (element === null) {
        lastJump = { hidden: true, hasPort: false, delta: 0, inside: false };
        return false;
      }
      const hidden = isHiddenNode(match.node);
      const port = unpinFollow(element);
      let delta = 0;
      if (port !== null && !hidden) {
        const rect = element.getBoundingClientRect();
        const frame = port.getBoundingClientRect();
        delta = rect.top - frame.top - frame.height / 2 + rect.height / 2;
        if (Math.abs(delta) > 2) {
          const limit = Math.max(0, port.scrollHeight - port.clientHeight);
          const before = port.scrollTop;
          port.scrollTop = Math.max(0, Math.min(limit, before + delta));
          delta = port.scrollTop - before;
        } else {
          delta = 0;
        }
      }
      let inside = port === null ? false : insidePort(port, element);
      if (!inside) {
        try {
          element.scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch (error) {
          element.scrollIntoView();
        }
        inside = port === null ? true : insidePort(port, element);
      }
      lastJump = { hidden: hidden, hasPort: port !== null, delta: Math.round(delta), inside: inside };
      return !hidden;
    }

    function snippetOf(match) {
      const text = match.node.nodeValue === null ? '' : match.node.nodeValue;
      const from = Math.max(0, match.start - SNIPPET_RADIUS);
      const to = Math.min(text.length, match.end + SNIPPET_RADIUS);
      return {
        pre: (from > 0 ? '…' : '') + text.slice(from, match.start),
        hit: text.slice(match.start, match.end),
        post: text.slice(match.end, to) + (to < text.length ? '…' : ''),
      };
    }

    /* ------------------------------------------------------------------ *
     * history paging
     * ------------------------------------------------------------------ */
    function sleep(ms) {
      return new Promise((resolve) => { window.setTimeout(resolve, ms); });
    }

    async function waitUntil(predicate, timeoutMs, isCancelled) {
      const started = Date.now();
      for (;;) {
        if (isCancelled()) return false;
        if (predicate()) return true;
        if (Date.now() - started > timeoutMs) return false;
        await sleep(120);
      }
    }

    /* Drive the conversation's own "load earlier" control so pages above the
     * loaded window enter the DOM. This is the same path the reader's scroll
     * triggers, so paging anchors and prepend handling stay intact. */
    function historyEdge() {
      const edge = document.querySelector('[data-chat-history]');
      if (edge === null) return null;
      const column = chatColumn();
      if (column !== null && !edge.contains(column) && !column.contains(edge)) {
        const port = scrollportOf(column);
        if (port !== null && !port.contains(edge)) return null;
      }
      return edge;
    }

    function moreHistoryButton() {
      const edge = historyEdge();
      if (edge === null) return null;
      const button = edge.querySelector('button');
      if (button === null || button.disabled) return null;
      return button;
    }

    /* ------------------------------------------------------------------ *
     * icons
     * ------------------------------------------------------------------ */
    function glyph(children, extraClass, size) {
      return h('svg', {
        className: 'dgf-glyph' + (extraClass === undefined ? '' : ' ' + extraClass),
        viewBox: '0 0 16 16',
        width: size === undefined ? 14 : size,
        height: size === undefined ? 14 : size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, children);
    }

    const ICON_SEARCH = glyph([
      h('circle', { key: 'c', cx: 7, cy: 7, r: 4.2 }),
      h('path', { key: 'p', d: 'M10.2 10.2 13.5 13.5' }),
    ], 'dgf-glyph-lead', 15);

    const ICON_PREV = glyph([h('path', { key: 'p', d: 'M9.5 3.5 5 8l4.5 4.5' })]);
    const ICON_NEXT = glyph([h('path', { key: 'p', d: 'M6.5 3.5 11 8l-4.5 4.5' })]);
    const ICON_CLOSE = glyph([h('path', { key: 'p', d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' })]);

    /* ------------------------------------------------------------------ *
     * styles
     * ------------------------------------------------------------------ */
    const CSS_TEXT = [
      /* Amber on purpose: on the dark canvas a brand-blue tint sits in the same hue
       * family as the surrounding chrome and reads as background. Amber is the
       * furthest hue away and the brightest luminance, so it survives both schemes
       * with only the shade changed. */
      '::highlight(' + HL_ALL + '){background-color:rgba(255,196,0,.42);',
      'text-decoration:underline;text-decoration-color:rgba(214,150,0,.95);text-decoration-thickness:2px}',
      '::highlight(' + HL_ACTIVE + '){background-color:#ffc400;color:#241a00;',
      'text-decoration:underline;text-decoration-color:#8a5a00;text-decoration-thickness:2px}',
      'body[data-ds-dark-theme] ::highlight(' + HL_ALL + '){background-color:rgba(255,214,102,.44);',
      'text-decoration-color:rgba(255,226,150,.95)}',
      'body[data-ds-dark-theme] ::highlight(' + HL_ACTIVE + '){background-color:#ffd166;color:#1a1400;',
      'text-decoration-color:#ffb703}',
      '.dgf-root{position:fixed;top:var(--dsh-frame-overlay-top,14px);right:18px;width:min(460px,calc(100vw - 28px));',
      'display:flex;flex-direction:column;pointer-events:auto;z-index:30;overflow:hidden;',
      'border:1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 62%, transparent);border-radius:14px;',
      'background:color-mix(in srgb, var(--dsw-alias-bg-overlay) 88%, transparent);',
      'backdrop-filter:blur(20px) saturate(150%);-webkit-backdrop-filter:blur(20px) saturate(150%);',
      'box-shadow:var(--dsw-shadow-lv3, none);color:var(--dsw-alias-label-primary);',
      'font:400 13px/1.45 var(--dsw-font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);',
      'animation:dgf-in .15s cubic-bezier(.2,.7,.3,1)}',
      '@keyframes dgf-in{from{opacity:0;transform:translateY(-6px) scale(.99)}to{opacity:1;transform:none}}',
      '@media (prefers-reduced-motion: reduce){.dgf-root{animation:none}}',
      '.dgf-main{display:flex;align-items:center;gap:6px;height:40px;padding:0 8px 0 11px}',
      '.dgf-glyph{flex:0 0 auto;display:block}',
      '.dgf-glyph-lead{color:var(--dsw-alias-label-secondary)}',
      '.dgf-input{flex:1 1 auto;min-width:0;height:100%;border:0;background:none;outline:none;',
      'color:inherit;font:inherit;letter-spacing:.01em}',
      '.dgf-input::placeholder{color:color-mix(in srgb, var(--dsw-alias-label-secondary) 72%, transparent)}',
      '.dgf-count{flex:0 0 auto;font:500 11px/1 var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);',
      'font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);padding:0 2px;white-space:nowrap}',
      '.dgf-count[data-empty]{color:var(--dsw-alias-state-warn-primary)}',
      '.dgf-sep{flex:0 0 auto;width:1px;height:16px;background:color-mix(in srgb, var(--dsw-alias-border-l1) 70%, transparent)}',
      '.dgf-btn{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;',
      'width:24px;height:24px;border:0;border-radius:7px;background:none;color:var(--dsw-alias-label-secondary);',
      'cursor:pointer;font:600 11px/1 var(--dsw-font-mono, ui-monospace, monospace);transition:background .12s,color .12s}',
      '.dgf-btn:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);color:var(--dsw-alias-label-primary)}',
      '.dgf-btn[aria-pressed="true"]{color:var(--dsw-alias-brand-primary);',
      'background:color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent)}',
      '.dgf-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dgf-foot{display:flex;align-items:center;gap:8px;height:26px;padding:0 10px 6px;',
      'font-size:11px;color:color-mix(in srgb, var(--dsw-alias-label-secondary) 88%, transparent)}',
      '.dgf-tabs{display:flex;align-items:center;gap:2px;flex:0 0 auto}',
      '.dgf-tab{border:0;background:none;border-radius:6px;padding:2px 7px;cursor:pointer;',
      'font:inherit;color:inherit;transition:background .12s,color .12s}',
      '.dgf-tab:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)}',
      '.dgf-tab[data-on]{color:var(--dsw-alias-label-primary);',
      'background:color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)}',
      '.dgf-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dgf-note{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dgf-note[data-warn]{color:var(--dsw-alias-state-warn-primary)}',
      '.dgf-act{flex:0 0 auto;border:0;background:none;padding:0;cursor:pointer;font:inherit;',
      'color:var(--dsw-alias-brand-primary)}',
      '.dgf-act:hover{text-decoration:underline}',
      '.dgf-list{flex:1 1 auto;min-height:0;max-height:min(46vh,320px);overflow:auto;',
      'border-top:1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 55%, transparent);padding:4px 0}',
      '.dgf-hit{display:flex;align-items:flex-start;gap:8px;width:100%;border:0;background:none;',
      'padding:5px 11px;cursor:pointer;text-align:start;font:inherit;color:inherit;',
      'border-inline-start:2px solid transparent}',
      '.dgf-hit:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)}',
      '.dgf-hit[data-active]{background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);',
      'border-inline-start-color:var(--dsw-alias-brand-primary)}',
      '.dgf-hit:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
      '.dgf-chip{flex:0 0 auto;max-width:104px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'font-size:10px;line-height:15px;padding:0 6px;border-radius:5px;',
      'border:1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 80%, transparent);',
      'color:var(--dsw-alias-label-secondary)}',
      '.dgf-snip{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
      'color:color-mix(in srgb, var(--dsw-alias-label-secondary) 92%, transparent)}',
      '.dgf-snip b{font-weight:600;color:var(--dsw-alias-label-primary);',
      'background:color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, transparent);border-radius:3px;padding:0 1px}',
      '.dgf-more{padding:5px 11px;font-size:10.5px;color:var(--dsw-alias-label-secondary);opacity:.8}',
    ].join('');

    /* ------------------------------------------------------------------ *
     * component
     * ------------------------------------------------------------------ */
    function FindBar() {
      const [snapshot, setSnapshot] = React.useState(() => Object.assign({}, shared));
      const [query, setQuery] = React.useState(remembered.query);
      const [scope, setScope] = React.useState(remembered.scope);
      const [caseSensitive, setCaseSensitive] = React.useState(remembered.caseSensitive);
      const [matches, setMatches] = React.useState([]);
      const [index, setIndex] = React.useState(0);
      const [pending, setPending] = React.useState(false);
      const [capped, setCapped] = React.useState(false);
      const [scopeFallback, setScopeFallback] = React.useState(false);
      const [hiddenHit, setHiddenHit] = React.useState(false);
      const [loadState, setLoadState] = React.useState(null);
      const [listOpen, setListOpen] = React.useState(true);
      const [jumpNote, setJumpNote] = React.useState(null);

      const inputRef = React.useRef(null);
      const listRef = React.useRef(null);
      const matchesRef = React.useRef([]);
      const indexRef = React.useRef(0);
      const anchorRef = React.useRef(null);
      const tokenRef = React.useRef(0);
      const loadingRef = React.useRef(false);
      const jumpTimerRef = React.useRef(null);
      const returnFocusRef = React.useRef(null);

      const opened = snapshot.open;

      React.useEffect(() => {
        listeners.add(setSnapshot);
        setSnapshot(Object.assign({}, shared));
        return () => { listeners.delete(setSnapshot); };
      }, []);

      React.useEffect(() => {
        remembered.query = query;
        remembered.scope = scope;
        remembered.caseSensitive = caseSensitive;
      }, [query, scope, caseSensitive]);

      React.useEffect(() => { indexRef.current = index; }, [index]);

      React.useEffect(() => () => {
        if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
      }, []);

      /* Open: focus and select so a second Ctrl+F retypes cleanly. Close: hand
       * focus back and drop the paint. */
      React.useEffect(() => {
        if (!opened) return undefined;
        window.setTimeout(() => {
          const input = inputRef.current;
          if (input === null) return;
          input.focus();
          try {
            input.select();
          } catch (error) {
            /* selection is best effort */
          }
        }, 0);
        const restoreTarget = document.activeElement;
        return () => {
          if (restoreTarget !== null && restoreTarget !== document.body
            && typeof restoreTarget.focus === 'function'
            && !document.querySelector('[data-dgf-ui]')?.contains(restoreTarget)) {
            try {
              restoreTarget.focus();
            } catch (error) {
              /* the target may have unmounted */
            }
          }
          clearPaint();
        };
      }, [opened, snapshot.signal]);

      /* Escape closes from anywhere, capture phase so panels cannot eat it. */
      React.useEffect(() => {
        if (!opened) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          closeBar();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => { document.removeEventListener('keydown', onKeyDown, true); };
      }, [opened]);

      const performSearch = React.useCallback((override) => {
        const options = override === undefined ? {} : override;
        const activeQuery = options.query === undefined ? query : options.query;
        const activeCase = options.caseSensitive === undefined ? caseSensitive : options.caseSensitive;
        const activeScope = options.scope === undefined ? scope : options.scope;
        const token = tokenRef.current + 1;
        tokenRef.current = token;

        if (activeQuery === '') {
          matchesRef.current = [];
          anchorRef.current = null;
          setMatches([]);
          setIndex(0);
          setCapped(false);
          setPending(false);
          setHiddenHit(false);
          setScopeFallback(false);
          return;
        }

        setPending(true);
        const finish = () => {
          if (token !== tokenRef.current) return;
          let root = document.body;
          let fallback = false;
          if (activeScope === 'chat') {
            const column = chatColumn();
            if (column === null) {
              fallback = true;
            } else {
              root = column;
            }
          }
          const nodes = collectTextNodes(root);
          const found = findMatches(nodes, activeQuery, activeCase);
          const limited = found.length > MAX_MATCHES;
          const list = limited ? found.slice(0, MAX_MATCHES) : found;

          const anchor = anchorRef.current;
          let nextIndex = Math.min(indexRef.current, Math.max(0, list.length - 1));
          if (anchor !== null) {
            const exact = list.findIndex((item) => item.node === anchor.node && item.start === anchor.start);
            if (exact >= 0) {
              nextIndex = exact;
            } else {
              const sameNode = list.findIndex((item) => item.node === anchor.node);
              nextIndex = sameNode >= 0 ? sameNode : nextIndex;
            }
          }
          if (nextIndex < 0) nextIndex = 0;

          matchesRef.current = list;
          setMatches(list);
          setIndex(nextIndex);
          setCapped(limited);
          setPending(false);
          setScopeFallback(fallback);
          const current = list[nextIndex];
          if (current === undefined) {
            anchorRef.current = null;
            setHiddenHit(false);
          } else {
            anchorRef.current = { node: current.node, start: current.start };
            setHiddenHit(isHiddenNode(current.node));
          }
        };
        if (typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(finish, { timeout: 400 });
        } else {
          let cancelled = false;
          void cancelled;
          finish();
        }
      }, [query, caseSensitive, scope]);

      /* Pull every older history page into the DOM before matching, so matches
       * far above the loaded window exist at all. The scrollport is restored to
       * the same content afterwards. */
      const loadAllHistory = React.useCallback(async (isCancelled) => {
        if (loadingRef.current) return;
        if (moreHistoryButton() === null) return;
        const column = chatColumn();
        if (column === null) return;
        loadingRef.current = true;
        const port = scrollportOf(column);
        const before = port === null ? null : { top: port.scrollTop, height: port.scrollHeight };
        let pages = 0;
        let cappedOut = false;
        const started = Date.now();
        setLoadState({ pages: 0, done: false, capped: false });
        try {
          for (;;) {
            if (isCancelled()) break;
            if (pages >= MAX_PAGES || Date.now() - started > LOAD_BUDGET_MS) {
              cappedOut = true;
              break;
            }
            const button = moreHistoryButton();
            if (button === null) break;
            const length = column.textContent === null ? 0 : column.textContent.length;
            button.click();
            pages += 1;
            setLoadState({ pages: pages, done: false, capped: false });
            const grew = await waitUntil(() => {
              const text = column.textContent;
              return (text === null ? 0 : text.length) > length;
            }, PAGE_WAIT_MS, isCancelled);
            if (!grew) break;
          }
        } finally {
          if (port !== null && before !== null) {
            const delta = port.scrollHeight - before.height;
            if (delta > 0) port.scrollTop = before.top + delta;
          }
          loadingRef.current = false;
          setLoadState(pages > 0 ? { pages: pages, done: true, capped: cappedOut } : null);
          if (pages > 0) performSearch({});
        }
      }, [performSearch]);

      /* Debounced search on input changes. */
      React.useEffect(() => {
        if (!opened) return undefined;
        const timer = window.setTimeout(() => { performSearch({}); }, 130);
        return () => { window.clearTimeout(timer); };
      }, [opened, query, caseSensitive, scope, performSearch]);

      /* Paged history: kick a load pass once per query/scope change. When all
       * pages are in, the control disappears and this becomes a no-op. */
      React.useEffect(() => {
        if (!opened || query === '') return undefined;
        let cancelled = false;
        const timer = window.setTimeout(() => {
          void loadAllHistory(() => cancelled);
        }, 280);
        return () => {
          cancelled = true;
          window.clearTimeout(timer);
        };
      }, [opened, query, scope, loadAllHistory]);

      /* New content anywhere re-runs the search, but not while a paging pass is
       * rewriting the transcript underneath us. */
      React.useEffect(() => {
        if (!opened || query === '') return undefined;
        let timer = null;
        const observer = new MutationObserver((records) => {
          if (loadingRef.current) return;
          let relevant = false;
          for (let i = 0; i < records.length; i += 1) {
            const target = records[i].target;
            const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
            if (element !== null && element.closest('[data-dgf-ui]') !== null) continue;
            relevant = true;
            break;
          }
          if (!relevant) return;
          if (timer !== null) window.clearTimeout(timer);
          timer = window.setTimeout(() => { performSearch({}); }, 420);
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        return () => {
          if (timer !== null) window.clearTimeout(timer);
          observer.disconnect();
        };
      }, [opened, query, performSearch]);

      React.useEffect(() => {
        if (!opened) return;
        paint(matches, index);
        const current = matches[index];
        anchorRef.current = current === undefined ? null : { node: current.node, start: current.start };
        setHiddenHit(current === undefined ? false : isHiddenNode(current.node));
      }, [opened, matches, index]);

      /* Keep the active row visible inside the list. */
      React.useEffect(() => {
        if (!opened || !listOpen) return;
        const list = listRef.current;
        if (list === null) return;
        const row = list.querySelector('[data-active]');
        if (row === null) return;
        const top = row.offsetTop;
        const bottom = top + row.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      }, [opened, index, listOpen]);

      /*
       * jump === false selects without scrolling, so a single click in the result
       * list only marks the row; the reader decides when to leave their position.
       */
      const goTo = React.useCallback((next, jump) => {
        const list = matchesRef.current;
        if (list.length === 0) return;
        const bounded = ((next % list.length) + list.length) % list.length;
        indexRef.current = bounded;
        setIndex(bounded);
        const match = list[bounded];
        if (match !== undefined) {
          anchorRef.current = { node: match.node, start: match.start };
          if (jump === false) {
            setHiddenHit(isHiddenNode(match.node));
          } else {
            setHiddenHit(!reveal(match));
            /* Report what the jump actually did, so a silent no-op and a jump to
             * where the reader already was do not look identical. */
            const probe = lastJump;
            const where = probe === null ? '' : (probe.hasPort ? t('portYes') : t('portNo'));
            setJumpNote(t('jumped', { index: bounded + 1, where: where, delta: probe === null ? 0 : probe.delta }));
            if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
            jumpTimerRef.current = window.setTimeout(() => {
              jumpTimerRef.current = null;
              setJumpNote(null);
            }, 2600);
            /* A tail-following transcript can re-pin the view for a few frames, so
             * re-assert the position while the reader has not moved elsewhere. */
            const retryDelays = [90, 260, 600, 1100];
            retryDelays.forEach((delay) => {
              window.setTimeout(() => {
                const anchor = anchorRef.current;
                if (anchor === null || anchor.node !== match.node) return;
                const element = match.node.parentElement;
                const port = element === null ? null : scrollportOf(element);
                if (port !== null && !insidePort(port, element)) reveal(match);
              }, delay);
            });
          }
        }
      }, []);

      const onInputKeyDown = (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          goTo(index + (event.shiftKey ? -1 : 1));
          return;
        }
        if (event.key === 'F3') {
          event.preventDefault();
          goTo(index + (event.shiftKey ? -1 : 1));
        }
      };

      if (!opened) return null;

      const total = matches.length;
      const rows = matches.slice(0, MAX_ROWS);
      const countText = pending ? '…' : total === 0 ? '0 / 0' : (index + 1) + ' / ' + total + (capped ? '+' : '');

      let note = null;
      let noteWarn = false;
      if (loadState !== null && !loadState.done) {
        note = t('loadingOlder', { pages: Math.max(1, loadState.pages) });
      } else if (jumpNote !== null) {
        note = jumpNote;
        noteWarn = hiddenHit;
      } else if (loadState !== null && loadState.done) {
        note = loadState.capped ? t('loadCapped', { pages: loadState.pages }) : t('loadDone', { pages: loadState.pages });
        noteWarn = loadState.capped;
      } else if (scopeFallback) {
        note = t('scopeChatMissing');
        noteWarn = true;
      } else if (!snapshot.bound) {
        note = t('noBinding');
        noteWarn = true;
      } else if (hiddenHit) {
        note = t('hiddenHit');
        noteWarn = true;
      } else if (pending) {
        note = t('searching');
      }

      return h('div', {
        className: 'dgf-root',
        'data-dgf-ui': '',
        role: 'search',
        'aria-label': t('title'),
      },
      h('style', { key: 'css' }, CSS_TEXT),
      h('div', { className: 'dgf-main', key: 'main' },
        ICON_SEARCH,
        h('input', {
          ref: inputRef,
          className: 'dgf-input',
          type: 'text',
          value: query,
          placeholder: t('placeholder'),
          autoComplete: 'off',
          autoCorrect: 'off',
          spellCheck: false,
          enterKeyHint: 'search',
          'aria-label': t('title'),
          onChange: (event) => { setQuery(event.target.value); },
          onKeyDown: onInputKeyDown,
        }),
        h('span', {
          className: 'dgf-count',
          role: 'status',
          'aria-live': 'polite',
          'data-empty': total === 0 && !pending ? '' : undefined,
        }, countText),
        h('span', { className: 'dgf-sep', 'aria-hidden': 'true' }),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('caseSensitive'),
          'aria-label': t('caseSensitive'),
          'aria-pressed': caseSensitive ? 'true' : 'false',
          onClick: () => { setCaseSensitive(!caseSensitive); },
        }, 'Aa'),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('prev'),
          'aria-label': t('prev'),
          onClick: () => { goTo(index - 1); },
        }, ICON_PREV),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('next'),
          'aria-label': t('next'),
          onClick: () => { goTo(index + 1); },
        }, ICON_NEXT),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('close'),
          'aria-label': t('close'),
          onClick: () => { closeBar(); },
        }, ICON_CLOSE)
      ),
      h('div', { className: 'dgf-foot', key: 'foot' },
        h('div', { className: 'dgf-tabs' },
          h('button', {
            type: 'button',
            className: 'dgf-tab',
            'data-on': scope === 'all' ? '' : undefined,
            'aria-pressed': scope === 'all' ? 'true' : 'false',
            onClick: () => { setScope('all'); },
          }, t('scopeAllShort')),
          h('button', {
            type: 'button',
            className: 'dgf-tab',
            'data-on': scope === 'chat' ? '' : undefined,
            'aria-pressed': scope === 'chat' ? 'true' : 'false',
            onClick: () => { setScope('chat'); },
          }, t('scopeChatShort')),
          h('button', {
            type: 'button',
            className: 'dgf-tab',
            'data-on': listOpen ? '' : undefined,
            'aria-pressed': listOpen ? 'true' : 'false',
            disabled: total === 0,
            onClick: () => { setListOpen(!listOpen); },
          }, t('listToggle'))
        ),
        h('span', {
          className: 'dgf-note',
          'data-warn': noteWarn ? '' : undefined,
        }, note === null ? '' : note)
      ),
      listOpen && total > 0 ? h('div', { className: 'dgf-list', key: 'list', ref: listRef },
        rows.map((match, position) => {
          const zone = zoneOf(match);
          const snip = snippetOf(match);
          return h('button', {
            key: position,
            type: 'button',
            className: 'dgf-hit',
            'data-active': position === index ? '' : undefined,
            title: t('rowHint'),
            onClick: () => {
              /* A click on the row that is already selected is the second click of
               * a double click; jump even if the dblclick event never arrives. */
              goTo(position, position === indexRef.current);
            },
            onDoubleClick: () => { goTo(position, true); },
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              goTo(position, true);
            },
          },
          h('span', { className: 'dgf-chip' }, zone.label),
          h('span', { className: 'dgf-snip' }, snip.pre, h('b', null, snip.hit), snip.post)
          );
        }),
        total > MAX_ROWS
          ? h('div', { className: 'dgf-more', key: 'more' }, t('listMore', { shown: MAX_ROWS, total: total }))
          : null
      ) : null
      );
    }

    /* ------------------------------------------------------------------ *
     * plugin
     * ------------------------------------------------------------------ */
    return {
      inject: ['slots', 'shortcuts', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const dispose = ctx.locale.register('globalFind', FALLBACK);
          const previous = translate;
          translate = ctx.locale.bind('globalFind');
          return () => {
            translate = previous;
            dispose();
          };
        }, 'global-find locale');

        ctx.slots.inject(SLOT, () => ctx.slots.register(
          { name: SLOT, id: ENTRY_ID, order: 90 },
          FindBar
        ));

        ctx.effect(() => {
          const command = {
            id: 'globalFind.open',
            label: () => t('title'),
            aliases: ['find', 'find-in-page', 'search-page', '页内查找'],
            defaults: {
              'desktop:windows': { code: 'KeyF', modifiers: ['primary'] },
              'desktop:linux': { code: 'KeyF', modifiers: ['primary'] },
              'desktop:macos': { code: 'KeyF', modifiers: ['primary'] },
              'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
              'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
            },
            regions: ['page', 'editable'],
            modals: [],
            resolve: () => ({ status: 'handled', run: openBar }),
          };
          try {
            return ctx.shortcuts.register(command);
          } catch (error) {
            patch({ bound: false });
            console.warn('[global-find] shortcut command was rejected', error);
            return undefined;
          }
        }, 'global-find shortcut');
      },
    };
  },
});
