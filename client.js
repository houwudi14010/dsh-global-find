/**
 * Find bar for the whole frame: Ctrl+F / Cmd+F opens it, every mounted panel is
 * searched at once (hidden panels included), and matches are painted with the
 * CSS Custom Highlight API so the conversation DOM is never mutated.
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
    /* 1200 ranges is roughly where a full repaint still lands inside one frame on
     * a long transcript; past it we stop collecting and say so in the counter. */
    const MAX_MATCHES = 1200;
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
        scope: '查找范围',
        scopePage: '整个界面（含所有面板）',
        scopeChat: '仅对话正文',
        scopeAllShort: '全部',
        scopeChatShort: '对话',
        scopeChatMissing: '没找到对话区，已改为整页查找',
        caseSensitive: '区分大小写',
        hiddenHit: '这处命中在未显示的区域',
        backToChat: '回到对话',
        noHighlight: '这个浏览器不支持高亮，只能定位',
        noBinding: '快捷键未绑定，可在设置 → 快捷键里指定',
        shortcut: '界面内查找',
      },
      en: {
        title: 'Find in page',
        placeholder: 'Find in this interface…',
        next: 'Next',
        prev: 'Previous',
        close: 'Close',
        empty: 'No matches',
        scope: 'Search scope',
        scopePage: 'Whole interface (all panels)',
        scopeChat: 'Conversation only',
        scopeAllShort: 'All',
        scopeChatShort: 'Chat',
        scopeChatMissing: 'No conversation area found — searching the whole page instead',
        caseSensitive: 'Match case',
        hiddenHit: 'This match is in a hidden region',
        backToChat: 'Back to conversation',
        noHighlight: 'This browser has no highlight support — jump only',
        noBinding: 'Shortcut not bound — set one in Settings → Shortcuts',
        shortcut: 'Find in page',
      },
    };

    const lang = (navigator.language || 'en').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
    const fallbackText = (key) => (FALLBACK[lang] && FALLBACK[lang][key]) || FALLBACK.en[key] || key;
    let translate = fallbackText;
    const t = (key) => translate(key);

    /* ------------------------------------------------------------------ *
     * shared state (the shortcut writes it, the overlay reads it)
     * ------------------------------------------------------------------ */
    let state = { open: false, signal: 0, bound: true };
    const listeners = new Set();
    function patch(next) {
      state = Object.assign({}, state, next);
      for (const fn of Array.from(listeners)) fn();
    }
    function openBar() {
      patch({ open: true, signal: state.signal + 1 });
    }

    function layoutService(ctx) {
      try {
        return ctx.reflect.get('layout') || null;
      } catch (err) {
        return null;
      }
    }
    let describeLayout = () => null;

    /* ------------------------------------------------------------------ *
     * search core
     * ------------------------------------------------------------------ */
    function conversationRoot() {
      const editor = document.querySelector('[contenteditable="true"]');
      if (!editor) return null;
      let node = editor;
      let best = null;
      for (let i = 0; i < 14 && node && node !== document.body; i += 1) {
        const scrolls = node.scrollHeight > node.clientHeight + 40;
        const long = node.textContent && node.textContent.length > 400;
        if (scrolls && long) best = node;
        node = node.parentElement;
      }
      return best;
    }

    function collectTextNodes(root) {
      const out = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (node.nodeType === 3) {
            return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
          }
          const el = node;
          if (SKIP_TAGS.has(el.tagName)) return NodeFilter.FILTER_REJECT;
          if (el.hasAttribute && el.hasAttribute('data-dgf-ui')) return NodeFilter.FILTER_REJECT;
          if (el.isContentEditable) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let node;
      while ((node = walker.nextNode())) {
        if (node.nodeType === 3) out.push(node);
      }
      return out;
    }

    function findMatches(nodes, query, caseSensitive) {
      const needle = caseSensitive ? query : query.toLowerCase();
      const found = [];
      for (const node of nodes) {
        const raw = node.nodeValue || '';
        const hay = caseSensitive ? raw : raw.toLowerCase();
        let from = 0;
        for (;;) {
          if (found.length >= MAX_MATCHES) return found;
          const at = hay.indexOf(needle, from);
          if (at < 0) break;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + needle.length);
          found.push({ range, node });
          from = at + Math.max(needle.length, 1);
        }
      }
      return found;
    }

    const canHighlight = typeof Highlight === 'function'
      && typeof CSS !== 'undefined' && !!CSS && !!CSS.highlights;

    function paint(matches, index) {
      if (!canHighlight) return;
      if (!matches.length) {
        CSS.highlights.delete(HL_ALL);
        CSS.highlights.delete(HL_ACTIVE);
        return;
      }
      const painted = matches.length > 300 ? matches.slice(0, 300) : matches;
      CSS.highlights.set(HL_ALL, new Highlight(...painted.map((m) => m.range)));
      const active = matches[index];
      if (active) CSS.highlights.set(HL_ACTIVE, new Highlight(active.range));
      else CSS.highlights.delete(HL_ACTIVE);
    }

    function clearPaint() {
      if (!canHighlight) return;
      CSS.highlights.delete(HL_ALL);
      CSS.highlights.delete(HL_ACTIVE);
    }

    /* Collapsed panels keep their box (translate + visibility), so geometry alone
     * would call them visible; ask the browser and fall back to computed style. */
    function isHiddenNode(node) {
      const el = node && node.parentElement;
      if (!el || !el.isConnected) return true;
      if (el.closest('[inert],[aria-hidden="true"]')) return true;
      if (typeof el.checkVisibility === 'function') {
        try {
          const visible = el.checkVisibility({
            checkVisibilityCSS: true,
            checkOpacity: false,
            contentVisibilityAuto: true,
            visibilityProperty: true,
          });
          if (!visible) return true;
        } catch (err) { /* older signature: fall through */ }
      }
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return true;
      return el.getClientRects().length === 0;
    }

    function reveal(match) {
      if (!match) return false;
      const el = match.node.parentElement;
      if (!el || isHiddenNode(match.node)) return false;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      return true;
    }

    /* ------------------------------------------------------------------ *
     * glyphs
     * ------------------------------------------------------------------ */
    function glyph(children, cls, size) {
      return h('svg', {
        className: cls,
        width: size || 14,
        height: size || 14,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, children);
    }
    const ICON_SEARCH = glyph([
      h('circle', { key: 'c', cx: 10.6, cy: 10.6, r: 6.1 }),
      h('path', { key: 'p', d: 'M15.4 15.4 20 20' }),
    ], 'dgf-ico', 15);
    const ICON_PREV = glyph([h('path', { key: 'p', d: 'm6.5 14 5.5-5.5 5.5 5.5' })]);
    const ICON_NEXT = glyph([h('path', { key: 'p', d: 'm6.5 10 5.5 5.5L17.5 10' })]);
    const ICON_CLOSE = glyph([h('path', { key: 'p', d: 'M7 7l10 10M17 7 7 17' })]);

    /* ------------------------------------------------------------------ *
     * component
     * ------------------------------------------------------------------ */
    const CSS_TEXT = [
      '::highlight(' + HL_ALL + '){background-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent);color:inherit;}',
      '::highlight(' + HL_ACTIVE + '){background-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);}',

      '.dgf-root{position:fixed;top:var(--dsh-frame-overlay-top,14px);right:18px;z-index:1;pointer-events:auto;',
      'width:min(430px,calc(100vw - 28px));box-sizing:border-box;display:flex;flex-direction:column;',
      'border-radius:14px;border:1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 62%, transparent);',
      'background:color-mix(in srgb, var(--dsw-alias-bg-overlay) 88%, transparent);',
      '-webkit-backdrop-filter:blur(20px) saturate(150%);backdrop-filter:blur(20px) saturate(150%);',
      'box-shadow:var(--dsw-shadow-lv3,0 12px 32px -14px color-mix(in srgb, var(--dsw-alias-label-primary) 30%, transparent));',
      'color:var(--dsw-alias-label-primary);',
      "font:13px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;",
      'transition:border-color .16s ease;animation:dgf-in .15s cubic-bezier(.2,.7,.3,1);}',
      '.dgf-root:focus-within{border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 38%, var(--dsw-alias-border-l1));}',
      '@keyframes dgf-in{from{opacity:0;transform:translateY(-6px) scale(.994);}to{opacity:1;transform:none;}}',
      '@media (prefers-reduced-motion:reduce){.dgf-root{animation:none;transition:none;}}',

      '.dgf-main{display:flex;align-items:center;height:40px;padding:0 7px 0 12px;}',
      '.dgf-ico{flex:0 0 auto;margin-right:8px;color:var(--dsw-alias-label-secondary);}',
      '.dgf-input{flex:1 1 auto;min-width:0;height:100%;padding:0;border:0;background:transparent;',
      'color:var(--dsw-alias-label-primary);font:inherit;letter-spacing:.01em;outline:none;}',
      '.dgf-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.72;}',
      '.dgf-count{flex:0 0 auto;min-width:54px;padding:0 4px 0 8px;text-align:right;',
      'color:var(--dsw-alias-label-secondary);font-size:11.5px;font-variant-numeric:tabular-nums;letter-spacing:.03em;}',
      '.dgf-count[data-empty="true"]{color:var(--dsw-alias-state-warn-primary);}',
      '.dgf-sep{flex:0 0 auto;width:1px;height:14px;margin:0 5px;',
      'background:color-mix(in srgb, var(--dsw-alias-border-l1) 78%, transparent);}',
      '.dgf-btn{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;',
      'padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);',
      'font:inherit;cursor:pointer;transition:background-color .12s ease,color .12s ease;}',
      '.dgf-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dgf-btn:active{background:var(--dsw-alias-bg-layer-1);}',
      '.dgf-btn:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dgf-btn[disabled]{opacity:.35;cursor:default;background:transparent;}',
      '.dgf-btn[data-on="true"]{color:var(--dsw-alias-brand-primary);',
      'background:color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, transparent);}',
      '.dgf-case{font-size:11.5px;font-weight:600;letter-spacing:-.02em;}',

      '.dgf-foot{display:flex;align-items:center;gap:8px;padding:0 10px 7px 12px;}',
      '.dgf-tabs{flex:0 0 auto;display:inline-flex;align-items:center;gap:1px;}',
      '.dgf-tab{flex:0 0 auto;padding:1.5px 6px;border:0;border-radius:5px;background:transparent;',
      'color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;letter-spacing:.02em;cursor:pointer;',
      'transition:background-color .12s ease,color .12s ease;}',
      '.dgf-tab:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dgf-tab[data-on="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}',
      '.dgf-tab:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.dgf-tab-sep{flex:0 0 auto;width:1px;height:9px;',
      'background:color-mix(in srgb, var(--dsw-alias-border-l1) 68%, transparent);}',
      '.dgf-note{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'text-align:right;font-size:11px;color:var(--dsw-alias-label-secondary);}',
      '.dgf-act{flex:0 0 auto;padding:1.5px 7px;border-radius:6px;font:inherit;font-size:11px;cursor:pointer;',
      'border:1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 68%, transparent);',
      'background:transparent;color:var(--dsw-alias-label-secondary);}',
      '.dgf-act:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary);}',
      '.dgf-act:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
    ].join('');

    function FindBar() {
      const [snapshot, setSnapshot] = React.useState(state);
      const [query, setQuery] = React.useState('');
      const [caseSensitive, setCaseSensitive] = React.useState(false);
      const [scope, setScope] = React.useState('page');
      const [matches, setMatches] = React.useState([]);
      const [index, setIndex] = React.useState(0);
      const [pending, setPending] = React.useState(false);
      const [capped, setCapped] = React.useState(false);
      const [hiddenHit, setHiddenHit] = React.useState(false);
      const [scopeFallback, setScopeFallback] = React.useState(false);

      const inputRef = React.useRef(null);
      const matchesRef = React.useRef([]);
      const returnFocusRef = React.useRef(null);
      const opened = snapshot.open;

      React.useEffect(() => {
        const fn = () => setSnapshot(state);
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      }, []);

      // focus every time the bar is opened, even when it was already open
      React.useEffect(() => {
        if (!opened) return;
        const node = inputRef.current;
        if (!node) return;
        node.focus({ preventScroll: true });
        node.select();
      }, [opened, snapshot.signal]);

      // open / close bookkeeping
      React.useEffect(() => {
        if (!opened) {
          clearPaint();
          const back = returnFocusRef.current;
          returnFocusRef.current = null;
          if (back && typeof back.focus === 'function' && back.isConnected) {
            try { back.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
          }
          return;
        }
        returnFocusRef.current = document.activeElement;
      }, [opened]);

      // Escape closes from anywhere, not only inside the bar
      React.useEffect(() => {
        if (!opened) return undefined;
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          patch({ open: false });
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [opened]);

      // debounced search, re-run when the page changes under us
      React.useEffect(() => {
        if (!opened || !query) {
          matchesRef.current = [];
          setMatches([]);
          setIndex(0);
          setPending(false);
          setCapped(false);
          setHiddenHit(false);
          setScopeFallback(false);
          clearPaint();
          return undefined;
        }

        let cancelled = false;
        let timer = null;

        const run = () => {
          if (cancelled) return;
          let root = null;
          if (scope === 'chat') {
            root = conversationRoot();
            setScopeFallback(!root);
          } else {
            setScopeFallback(false);
          }
          const target = root || document.body;
          const found = findMatches(collectTextNodes(target), query, caseSensitive);
          matchesRef.current = found;
          setMatches(found);
          setIndex(0);
          setHiddenHit(false);
          setCapped(found.length >= MAX_MATCHES);
          setPending(false);
        };

        setPending(true);
        timer = setTimeout(run, 130);

        const observer = new MutationObserver((records) => {
          const own = records.every((record) => {
            const node = record.target;
            const el = node.nodeType === 1 ? node : node.parentElement;
            return !!(el && el.closest && el.closest('[data-dgf-ui]'));
          });
          if (own) return;
          setPending(true);
          if (timer) clearTimeout(timer);
          timer = setTimeout(run, 420);
        });
        const observed = scope === 'chat' ? (conversationRoot() || document.body) : document.body;
        observer.observe(observed, { childList: true, subtree: true, characterData: true });

        return () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
          observer.disconnect();
        };
      }, [opened, query, caseSensitive, scope]);

      // the active ring is painted here and nowhere else
      React.useEffect(() => {
        paint(matchesRef.current, index);
      }, [index, matches]);

      const total = matches.length;

      const step = React.useCallback((delta) => {
        const all = matchesRef.current;
        if (!all.length) return;
        const next = (index + delta + all.length) % all.length;
        setIndex(next);
        setHiddenHit(!reveal(all[next]));
      }, [index]);

      const onInputKeyDown = React.useCallback((event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
        step(event.shiftKey ? -1 : 1);
      }, [step]);

      if (!opened) return null;

      const counter = pending
        ? '…'
        : total
          ? (index + 1) + ' / ' + total + (capped ? '+' : '')
          : (query ? t('empty') : '');

      const note = !snapshot.bound
        ? { kind: 'warn', text: t('noBinding') }
        : !canHighlight
          ? { kind: 'warn', text: t('noHighlight') }
          : scopeFallback
            ? { kind: 'info', text: t('scopeChatMissing') }
            : hiddenHit
              ? { kind: 'hidden', text: t('hiddenHit') }
              : null;

      const backToChat = note && note.kind === 'hidden'
        ? h('button', {
          type: 'button',
          className: 'dgf-act',
          onClick: () => {
            const layout = describeLayout();
            if (!layout || typeof layout.selectPanel !== 'function') return;
            try { layout.selectPanel(null); } catch (err) { /* ignore */ }
            setTimeoutDeferred(() => {
              const target = matchesRef.current[index];
              if (target) setHiddenHit(!reveal(target));
            });
          },
        }, t('backToChat'))
        : null;

      const emptyQuery = !pending && total === 0 && !!query;

      const scopeTab = (value, label, hint) => h('button', {
        type: 'button',
        className: 'dgf-tab',
        title: hint,
        'aria-pressed': scope === value,
        'data-on': scope === value ? 'true' : 'false',
        onClick: () => setScope(value),
      }, label);

      return h('div', {
        className: 'dgf-root',
        'data-dgf-ui': 'true',
        role: 'search',
        dir: 'auto',
      },
      h('style', { key: 'style' }, CSS_TEXT),
      h('div', { className: 'dgf-main', key: 'main' },
        ICON_SEARCH,
        h('input', {
          ref: inputRef,
          className: 'dgf-input',
          type: 'text',
          value: query,
          spellCheck: false,
          autoComplete: 'off',
          enterKeyHint: 'search',
          'aria-label': t('title'),
          placeholder: t('placeholder'),
          onChange: (event) => setQuery(event.target.value),
          onKeyDown: onInputKeyDown,
        }),
        h('span', {
          className: 'dgf-count',
          role: 'status',
          'aria-live': 'polite',
          'data-empty': emptyQuery ? 'true' : 'false',
        }, counter),
        h('span', { className: 'dgf-sep', 'aria-hidden': 'true' }),
        h('button', {
          type: 'button',
          className: 'dgf-btn dgf-case',
          title: t('caseSensitive'),
          'aria-label': t('caseSensitive'),
          'aria-pressed': caseSensitive,
          'data-on': caseSensitive ? 'true' : 'false',
          onClick: () => setCaseSensitive((value) => !value),
        }, 'Aa'),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('prev'),
          'aria-label': t('prev'),
          disabled: !total,
          onClick: () => step(-1),
        }, ICON_PREV),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('next'),
          'aria-label': t('next'),
          disabled: !total,
          onClick: () => step(1),
        }, ICON_NEXT),
        h('button', {
          type: 'button',
          className: 'dgf-btn',
          title: t('close'),
          'aria-label': t('close'),
          onClick: () => patch({ open: false }),
        }, ICON_CLOSE)),
      h('div', { className: 'dgf-foot', key: 'foot' },
        h('div', { className: 'dgf-tabs', role: 'group', 'aria-label': t('scope') },
          scopeTab('page', t('scopeAllShort'), t('scopePage')),
          h('span', { className: 'dgf-tab-sep', 'aria-hidden': 'true' }),
          scopeTab('chat', t('scopeChatShort'), t('scopeChat'))),
        note ? h('span', { className: 'dgf-note', title: note.text }, note.text) : h('span', { className: 'dgf-note' }),
        backToChat));
    }

    function setTimeoutDeferred(fn) {
      Promise.resolve().then(() => {
        try { fn(); } catch (err) { /* ignore */ }
      });
    }

    /* ------------------------------------------------------------------ *
     * plugin
     * ------------------------------------------------------------------ */
    return {
      inject: ['slots', 'shortcuts', 'locale'],

      apply(ctx) {
        ctx.effect(() => {
          let dispose = () => {};
          try {
            const off = ctx.locale.register('globalFind', { zh: FALLBACK.zh, en: FALLBACK.en });
            if (typeof off === 'function') dispose = off;
            const bound = ctx.locale.bind('globalFind');
            translate = (key) => {
              try {
                const value = bound(key);
                if (typeof value === 'string' && value) return value;
              } catch (err) { /* fall through */ }
              return fallbackText(key);
            };
          } catch (err) {
            // registry unavailable or namespace taken: module fallback strings stay in charge
          }
          return () => {
            translate = fallbackText;
            dispose();
          };
        }, 'global find: strings');

        describeLayout = () => layoutService(ctx);

        ctx.slots.inject(SLOT, () => ctx.slots.register(
          { name: SLOT, id: ENTRY_ID, order: 90 },
          FindBar,
        ));

        /* Web profiles only accept multi-modifier or two-key primary chords, so the
         * browser keeps its native Ctrl+F; desktop binds the bare primary chord. */
        const defaults = {
          'desktop:windows': { code: 'KeyF', modifiers: ['primary'] },
          'desktop:linux': { code: 'KeyF', modifiers: ['primary'] },
          'desktop:macos': { code: 'KeyF', modifiers: ['primary'] },
          'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
          'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
        };

        ctx.effect(() => {
          let dispose = null;
          try {
            dispose = ctx.shortcuts.register({
              id: 'globalFind.open',
              label: () => t('shortcut'),
              aliases: ['find', 'find-in-page', 'search-page', '页内查找'],
              defaults,
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => ({ status: 'handled', run: openBar }),
            });
            patch({ bound: true });
          } catch (err) {
            patch({ bound: false });
            console.warn('[global-find] shortcut command was rejected', err);
          }
          return () => {
            if (typeof dispose === 'function') dispose();
          };
        }, 'global find: shortcut');
      },
    };
  },
});
