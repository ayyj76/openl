(() => {
  'use strict';
  const LIMIT = 8;

  function createStore({ fetchImage, onChange, onSelect }) {
    let entries = [];
    let sequence = 0;
    let selected = null;

    function publish() { onChange(entries.slice(), selected); }
    async function add(payload) {
      const entry = { id: ++sequence, kind: payload.kind, label: payload.label, time: new Date(), state: 'loading', payload: null };
      entries.unshift(entry);
      entries = entries.slice(0, LIMIT);
      selected = entry.id;
      publish();
      try {
        const responses = await Promise.all([fetchImage(payload.inputUrl), fetchImage(payload.outputUrl)]);
        if (responses.some((response) => !response.ok)) throw new Error('影像读取失败');
        const [inputBlob, outputBlob] = await Promise.all(responses.map((response) => response.blob()));
        if (!entries.includes(entry)) return;
        entry.payload = { ...payload, inputBlob, outputBlob };
        entry.state = 'ready';
      } catch (_error) {
        if (!entries.includes(entry)) return;
        entry.state = 'error';
      }
      publish();
    }
    function select(id) {
      const entry = entries.find((item) => item.id === id);
      if (!entry || entry.state !== 'ready') return false;
      if (onSelect(entry.payload) === false) return false;
      selected = id;
      publish();
      return true;
    }
    function clear() { entries = []; selected = null; publish(); }
    function deselect() { selected = null; publish(); }
    return { add, select, clear, deselect };
  }

  function create({ onSelect }) {
    const list = document.getElementById('history-list');
    const status = document.getElementById('history-status');
    const clear = document.getElementById('history-clear');
    if (!list || !status || !clear) return null;
    let store;
    const update = (entries, selected) => {
      list.replaceChildren();
      for (const entry of entries) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'history-item';
        button.disabled = entry.state !== 'ready';
        button.setAttribute('aria-pressed', String(entry.id === selected));
        const title = document.createElement('strong');
        title.textContent = entry.label;
        const meta = document.createElement('span');
        const type = entry.kind === 'live' ? '实时推理' : entry.kind === 'cached' ? '缓存示例' : '自选研究输入';
        meta.textContent = `${type} · ${entry.time.toLocaleTimeString('zh-CN', { hour12: false })}${entry.state === 'loading' ? ' · 保存中' : entry.state === 'error' ? ' · 保存失败' : ''}`;
        button.append(title, meta);
        button.addEventListener('click', () => store.select(entry.id));
        list.append(button);
      }
      clear.disabled = entries.length === 0;
      status.textContent = entries.length ? '仅保留在当前页面，最多 8 条。' : '暂无记录。';
    };
    store = createStore({ fetchImage: (url) => fetch(url), onChange: update, onSelect });
    clear.addEventListener('click', store.clear);
    update([], null);
    return store;
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { createStore, LIMIT };
  if (typeof window !== 'undefined') window.OpenLHistory = { create };
})();
