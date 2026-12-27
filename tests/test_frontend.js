const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');

class ElementStub {
  constructor(id = '') {
    this.id = id;
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this._value = '';
    this.files = [];
    this.href = '';
    this.className = '';
    this.attributes = {};
    this.listeners = new Map();
    this.children = [];
    this.style = {};
    this.clientWidth = 300;
    this.clientHeight = 200;
    this.classes = new Set();
    this.pointerCaptures = new Set();
    this.clickCount = 0;
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (shouldAdd) this.classes.add(name);
        else this.classes.delete(name);
        return shouldAdd;
      },
      contains: (name) => this.classes.has(name),
    };
  }

  addEventListener(type, callback) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(callback);
    this.listeners.set(type, listeners);
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; if (name === 'href') this.href = ''; }

  set value(value) {
    this._value = String(value);
    if (this.id === 'research-file' && !this._value) this.files = [];
  }
  get value() { return this._value; }

  append(child) { this.children.push(child); }

  replaceChildren(...children) { this.children = children; }

  querySelector(selector) {
    if (selector === 'img') return this.children.find((child) => child.tagName === 'IMG') || null;
    return null;
  }

  setPointerCapture(pointerId) { this.pointerCaptures.add(pointerId); }
  cloneNode() { const clone = new ElementStub(); clone.tagName = this.tagName; clone.src = this.src; return clone; }
  hasPointerCapture(pointerId) { return this.pointerCaptures.has(pointerId); }
  releasePointerCapture(pointerId) { this.pointerCaptures.delete(pointerId); }

  click() {
    this.clickCount += 1;
    this.dispatch('click');
  }

  dispatch(type, event = {}) {
    const dispatched = { target: this, preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const listener of this.listeners.get(type) || []) listener(dispatched);
    return dispatched;
  }
}

const ids = [
  'infer-button', 'example-button', 'model-state', 'device-state', 'model-message',
  'model-badge', 'system-message', 'system-state', 'input-viewport', 'output-viewport',
  'input-caption', 'output-caption', 'download-input', 'download-output', 'result-type',
  'result-subtitle', 'result-message', 'elapsed', 'error-box', 'result-evidence',
  'evidence-summary', 'evidence-raw', 'evidence-status-note', 'evidence-title',
  'download-summary', 'summary-download-status', 'summary-download-anchor',
  'input-heading', 'output-heading',
  'zoom-in', 'zoom-out', 'zoom-reset', 'zoom-level', 'pan-position', 'refresh-status',
  'display-brightness', 'display-contrast', 'brightness-value', 'contrast-value', 'display-reset',
  'research-file', 'research-file-status', 'research-readiness', 'research-error', 'research-button', 'clear-result',
  'consent-rights', 'consent-deidentified', 'consent-orientation', 'consent-normalized',
];

function createHarness({ statusResponder = status, exampleStatusResponder = () => jsonResponse({ example_ready: true, service_instance: 'first' }), clipboard = undefined } = {}) {
  const elements = new Map(ids.map((id) => [id, new ElementStub(id)]));
  for (const id of ['result-type', 'error-box', 'research-error', 'result-evidence', 'evidence-status-note', 'download-input', 'download-output', 'summary-download-anchor']) {
    elements.get(id).hidden = true;
  }
  elements.get('download-summary').disabled = true;
  for (const id of ['display-brightness', 'display-contrast', 'display-reset']) elements.get(id).disabled = true;
  elements.get('display-brightness').value = '100';
  elements.get('display-contrast').value = '100';
  elements.get('input-heading').textContent = '公开样本 · 增强前';
  elements.get('output-heading').textContent = '模型合成结果';
  const requests = [];
  const pendingImages = [];
  const routes = [{ url: '/api/status', respond: statusResponder },
    { url: '/api/example-status', respond: exampleStatusResponder }];
  const createdBlobUrls = [];
  const revokedBlobUrls = [];
  const windowListeners = new Map();
  const scheduledTimers = [];

  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new ElementStub(id));
      return elements.get(id);
    },
    createElement(tag) { return new ElementStub(tag); },
    querySelectorAll(selector) {
      assert.equal(selector, '.image-viewport img');
      return ['input-viewport', 'output-viewport']
        .flatMap((id) => elements.get(id).children)
        .filter((child) => child.tagName === 'IMG');
    },
  };

  class ImageStub extends ElementStub {
    constructor() {
      super();
      this.tagName = 'IMG';
      this.naturalWidth = 384;
      this.naturalHeight = 384;
      this.decode = () => new Promise((resolve, reject) => {
        this.resolveDecode = resolve;
        this.rejectDecode = reject;
      });
      pendingImages.push(this);
    }
    set src(value) { this._src = value; }
    get src() { return this._src; }
  }

  class BlobStub {
    constructor(parts, options) { this.parts = parts; this.type = options.type; }
  }
  class URLStub extends URL {}
  URLStub.createObjectURL = (blob) => {
    const value = `blob:local.test/${createdBlobUrls.length + 1}`;
    createdBlobUrls.push({ value, blob });
    return value;
  };
  URLStub.revokeObjectURL = (value) => revokedBlobUrls.push(value);

  const context = vm.createContext({
    document,
    window: {
      location: { href: 'http://local.test/' },
      navigator: { clipboard },
      addEventListener(type, callback) {
        const listeners = windowListeners.get(type) || [];
        listeners.push(callback);
        windowListeners.set(type, listeners);
      },
    },
    URL: URLStub,
    Image: ImageStub,
    Blob: BlobStub,
    atob,
    TextDecoder,
    DataView,
    Uint8Array,
    ArrayBuffer,
    fetch: async (url, options) => {
      requests.push({ url, options });
      const route = routes.find((candidate) => candidate.url === url);
      if (!route) throw new Error(`Unexpected request: ${url}`);
      return route.respond();
    },
    Promise,
    Number,
    String,
    JSON,
    Error,
    setTimeout: (callback, delay) => {
      scheduledTimers.push({ callback, delay });
      return scheduledTimers.length;
    },
    clearTimeout() {},
  });

  vm.runInContext(appSource, context, { filename: 'app.js' });
  return { elements, pendingImages, requests, routes, createdBlobUrls, revokedBlobUrls, windowListeners, scheduledTimers };
}

const jsonResponse = (body, ok = true, status = 200) => ({
  ok,
  status,
  statusText: ok ? 'OK' : 'Bad Request',
  json: async () => body,
});

const status = () => jsonResponse({ model_ready: true, example_ready: true, research_ready: true, device: 'cpu', service_instance: 'first' });
const result = (kind, suffix, extra = {}) => ({
  kind,
  service_instance: 'first',
  input_url: `/api/artifact/${suffix}-input`,
  output_url: `/api/artifact/${suffix}-output`,
  message: `${suffix} result`,
  ...extra,
});

async function flush() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

test('a manual status check announces completion', async () => {
  const h = createHarness();
  await flush();
  h.elements.get('refresh-status').click();
  await flush();
  assert.match(h.elements.get('system-message').textContent, /^检查完成：/);
});

test('known inference errors offer actionable guidance while unknown errors remain visible', async () => {
  const h = createHarness();
  let message = 'Inference is busy; retry after the current run finishes.';
  h.routes.push({ url: '/api/infer', respond: () => jsonResponse({ message }, false, 409) });
  await flush();
  h.elements.get('infer-button').click();
  await flush();
  assert.match(h.elements.get('error-box').textContent, /等待当前任务结束后重试/);
  message = 'Inference failed: RuntimeError.';
  h.elements.get('infer-button').click();
  await flush();
  assert.match(h.elements.get('error-box').textContent, /本地推理失败（RuntimeError）.*缓存示例/);
  message = 'Unrecognized adapter error: RuntimeError.';
  h.elements.get('infer-button').click();
  await flush();
  assert.match(h.elements.get('error-box').textContent, /Unrecognized adapter error: RuntimeError/);
});

test('service status clears stale readiness and device on disconnect, then recovers', async () => {
  const h = createHarness();
  await flush();
  const el = (id) => h.elements.get(id);
  assert.equal(el('device-state').textContent, 'cpu');
  assert.equal(el('local-tag-label').textContent, '本机服务在线');
  assert.equal(el('system-state').classList.contains('ready'), true);
  h.routes[0].respond = () => { throw new Error('connection failed'); };
  h.routes[1].respond = () => { throw new Error('connection failed'); };
  el('refresh-status').click();
  await flush();
  assert.equal(el('system-state').classList.contains('ready'), false);
  assert.equal(el('system-state').classList.contains('error'), true);
  assert.equal(el('device-state').textContent, '不可用');
  assert.equal(el('local-tag-label').textContent, '本机服务离线');
  assert.equal(el('local-tag').classList.contains('offline'), true);
  assert.match(el('system-message').textContent, /start-local\.cmd.*重新检查/);
  assert.match(el('model-message').textContent, /无法检查模型与设备/);
  assert.equal(el('infer-button').disabled, true);
  assert.equal(el('example-button').disabled, true);
  assert.equal(el('research-file').disabled, true);
  el('clear-result').click();
  assert.equal(el('research-file').disabled, true, 'clearing the result must not re-enable offline inputs');
  let resolveRecovery;
  h.routes[0].respond = () => new Promise((resolve) => { resolveRecovery = resolve; });
  h.routes[1].respond = () => jsonResponse({ example_ready: true, service_instance: 'first' });
  el('refresh-status').click();
  await flush();
  assert.match(el('system-message').textContent, /缓存示例可用.*仍在检查/);
  assert.equal(el('infer-button').disabled, true);
  resolveRecovery(status());
  await flush();
  assert.equal(el('system-state').classList.contains('ready'), true);
  assert.equal(el('system-state').classList.contains('error'), false);
  assert.equal(el('device-state').textContent, 'cpu');
  assert.equal(el('local-tag-label').textContent, '本机服务在线');
  assert.equal(el('local-tag').classList.contains('offline'), false);
  assert.equal(el('infer-button').disabled, false);
  assert.equal(el('example-button').disabled, false);
  assert.equal(el('research-file').disabled, false);
});

test('a later model status failure rechecks and restores an available cache', async () => {
  const h = createHarness();
  await flush();
  h.routes[0].respond = () => { throw new Error('model status failed'); };
  h.elements.get('refresh-status').click();
  await flush();
  assert.equal(h.requests.filter((entry) => entry.url === '/api/example-status').length, 2);
  assert.equal(h.elements.get('local-tag-label').textContent, '本机服务在线');
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('infer-button').disabled, true);
  assert.match(h.elements.get('system-message').textContent, /缓存示例可用.*模型状态检查失败/);
});

test('a delayed cache recovery cannot overwrite a newer successful status', async () => {
  const h = createHarness();
  await flush();
  await loadCachedResult(h);
  let finishOldCache;
  h.routes[0].respond = () => { throw new Error('model status failed'); };
  h.routes[1].respond = () => new Promise((resolve) => { finishOldCache = resolve; });
  h.elements.get('refresh-status').click();
  await flush();
  assert.equal(typeof finishOldCache, 'function');
  h.routes[0].respond = status;
  h.routes[1].respond = () => jsonResponse({ example_ready: true, service_instance: 'first' });
  h.elements.get('refresh-status').click();
  await flush();
  finishOldCache(jsonResponse({ example_ready: false, service_instance: 'old' }));
  await flush();
  assert.equal(h.elements.get('infer-button').disabled, false);
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('device-state').textContent, 'cpu');
  assert.equal(h.elements.get('download-output').hidden, false);
});

test('cached example becomes available during a slow initial model check', async () => {
  let finishStatus;
  const h = createHarness({ statusResponder: () => new Promise((resolve) => { finishStatus = resolve; }) });
  await flush();
  const el = (id) => h.elements.get(id);
  assert.equal(el('example-button').disabled, false);
  assert.equal(el('infer-button').disabled, true);
  assert.match(el('system-message').textContent, /缓存示例可用.*仍在检查/);
  assert.equal(el('device-state').textContent, '正在检查');
  finishStatus(status());
  await flush();
  assert.equal(el('infer-button').disabled, false);
  assert.equal(el('device-state').textContent, 'cpu');
});

test('retry during initial slow checks starts a fresh cache check', async () => {
  const cacheChecks = [];
  const h = createHarness({
    statusResponder: () => new Promise(() => {}),
    exampleStatusResponder: () => new Promise((resolve) => { cacheChecks.push(resolve); }),
  });
  await flush();
  h.elements.get('refresh-status').click();
  await flush();
  assert.equal(cacheChecks.length, 2);
  cacheChecks[0](jsonResponse({ example_ready: false, service_instance: 'old' }));
  cacheChecks[1](jsonResponse({ example_ready: true, service_instance: 'new' }));
  await flush();
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('infer-button').disabled, true);
  assert.match(h.elements.get('system-message').textContent, /缓存示例可用/);
});

test('a failed model status preserves a confirmed available cached example', async () => {
  let rejectStatus;
  const h = createHarness({ statusResponder: () => new Promise((_resolve, reject) => { rejectStatus = reject; }) });
  await flush();
  rejectStatus(new Error('model status failed'));
  await flush();
  assert.equal(h.elements.get('local-tag-label').textContent, '本机服务在线');
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('infer-button').disabled, true);
  assert.match(h.elements.get('system-message').textContent, /缓存示例可用.*模型状态检查失败/);
});

test('late cache confirmation recovers an earlier model status failure', async () => {
  let finishCache;
  const h = createHarness({
    statusResponder: () => { throw new Error('model status failed'); },
    exampleStatusResponder: () => new Promise((resolve) => { finishCache = resolve; }),
  });
  await flush();
  assert.equal(h.elements.get('local-tag-label').textContent, '本机服务离线');
  finishCache(jsonResponse({ example_ready: true, service_instance: 'first' }));
  await flush();
  assert.equal(h.elements.get('local-tag-label').textContent, '本机服务在线');
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('infer-button').disabled, true);
  assert.match(h.elements.get('system-message').textContent, /缓存示例可用.*模型状态检查失败/);
});

test('distinguishes checked dependencies from a model loaded into this service', async () => {
  const h = createHarness();
  await flush();
  const el = (id) => h.elements.get(id);
  assert.equal(el('model-state').textContent, '文件与依赖已检查');
  h.routes[0].respond = () => jsonResponse({ model_ready: true, research_ready: true,
    example_ready: true, model_loaded: true, device: 'cpu', message: '模型已加载；固定样本推理所需文件可用。' });
  el('refresh-status').click();
  await flush();
  assert.equal(el('model-state').textContent, '模型已加载');
  assert.equal(el('model-badge').textContent, '可用');
  assert.equal(el('model-message').textContent, '');
});

test('late initial example status cannot override a completed full status', async () => {
  let finishExampleStatus;
  const h = createHarness({ exampleStatusResponder: () => new Promise((resolve) => { finishExampleStatus = resolve; }) });
  await flush();
  finishExampleStatus(jsonResponse({ example_ready: false, service_instance: 'old' }));
  await flush();
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('infer-button').disabled, false);
  assert.equal(h.elements.get('device-state').textContent, 'cpu');
});

test('slow status check explains the delay without declaring the service offline', async () => {
  let finishStatus;
  const h = createHarness({ statusResponder: () => new Promise((resolve) => { finishStatus = resolve; }) });
  await flush();
  const notice = h.scheduledTimers.find((timer) => timer.delay === 15000);
  assert.ok(notice);
  notice.callback();
  assert.match(h.elements.get('system-message').textContent, /耗时较长.*仍在等待/);
  assert.match(h.elements.get('model-message').textContent, /不代表服务已离线/);
  assert.equal(h.elements.get('example-button').disabled, false);
  assert.equal(h.elements.get('local-tag-label').textContent, '本机服务在线');
  finishStatus(status());
  await flush();
  const settledMessage = h.elements.get('system-message').textContent;
  notice.callback();
  assert.equal(h.elements.get('system-message').textContent, settledMessage);
  assert.equal(h.elements.get('infer-button').disabled, false);
});

test('out-of-order status checks cannot overwrite a newer status', async () => {
  const h = createHarness();
  await flush();
  const el = (id) => h.elements.get(id);
  let resolveOld;
  h.routes[0].respond = () => new Promise((resolve) => { resolveOld = resolve; });
  el('refresh-status').click();
  await flush();
  assert.match(el('system-message').textContent, /正在重新检查.*上次检查结果/);
  h.routes[0].respond = () => { throw new Error('offline'); };
  h.routes[1].respond = () => { throw new Error('offline'); };
  el('refresh-status').click();
  await flush();
  resolveOld(status());
  await flush();
  assert.equal(el('device-state').textContent, '不可用');
  assert.equal(el('infer-button').disabled, true);
  assert.equal(el('system-state').classList.contains('error'), true);

  let rejectOld;
  h.routes[1].respond = () => jsonResponse({ example_ready: true, service_instance: 'first' });
  h.routes[0].respond = () => new Promise((_resolve, reject) => { rejectOld = reject; });
  el('refresh-status').click();
  await flush();
  h.routes[0].respond = status;
  el('refresh-status').click();
  await flush();
  rejectOld(new Error('old failure'));
  await flush();
  assert.equal(el('device-state').textContent, 'cpu');
  assert.equal(el('infer-button').disabled, false);
  assert.equal(el('system-state').classList.contains('ready'), true);
});

test('server-backed downloads become unavailable offline and after a server restart', async () => {
  const h = createHarness();
  await flush();
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'restart')) });
  h.elements.get('example-button').click();
  await completeImages(h);
  const el = (id) => h.elements.get(id);
  const oldImage = el('output-viewport').children[0];
  assert.equal(el('download-output').hidden, false);
  h.routes[0].respond = () => { throw new Error('offline'); };
  h.routes[1].respond = () => { throw new Error('offline'); };
  el('refresh-status').click();
  await flush();
  assert.equal(el('download-output').hidden, true);
  assert.match(el('download-availability-note').textContent, /暂不可用/);
  assert.equal(el('output-viewport').children[0], oldImage);
  h.routes[0].respond = status;
  h.routes[1].respond = () => jsonResponse({ example_ready: true, service_instance: 'first' });
  el('refresh-status').click();
  await flush();
  assert.equal(el('download-output').hidden, false);
  assert.equal(el('download-availability-note').hidden, true);
  h.routes[0].respond = () => jsonResponse({ model_ready: true, example_ready: true, service_instance: 'second' });
  el('refresh-status').click();
  await flush();
  assert.equal(el('download-input').hidden, true);
  assert.equal(el('download-output').hidden, true);
  assert.match(el('download-availability-note').textContent, /已重启/);
  assert.equal(el('output-viewport').children[0], oldImage);
  el('clear-result').click();
  assert.equal(el('download-availability-note').hidden, true);
});

test('quick cache check detects a restarted service before its full status returns', async () => {
  const h = createHarness();
  await loadCachedResult(h);
  const el = (id) => h.elements.get(id);
  const image = el('output-viewport').children[0];
  h.routes[0].respond = () => { throw new Error('offline'); };
  h.routes[1].respond = () => { throw new Error('offline'); };
  el('refresh-status').click();
  await flush();
  assert.equal(el('download-output').hidden, true);
  let finishStatus;
  h.routes[0].respond = () => new Promise((resolve) => { finishStatus = resolve; });
  h.routes.find((route) => route.url === '/api/example-status').respond = () =>
    jsonResponse({ example_ready: true, service_instance: 'second' });
  el('refresh-status').click();
  await flush();
  assert.equal(el('download-output').hidden, true);
  assert.match(el('download-availability-note').textContent, /已重启/);
  assert.equal(el('output-viewport').children[0], image);
  assert.equal(el('example-button').disabled, false);
  finishStatus(jsonResponse({ model_ready: true, research_ready: true, example_ready: true, service_instance: 'second' }));
  await flush();
  assert.equal(el('download-output').hidden, true);
});

test('clearing a pending run resets its busy indicator without affecting a newer run', async () => {
  const h = createHarness();
  await flush();
  const el = (id) => h.elements.get(id);
  let resolveOld;
  h.routes.push({ url: '/api/infer', respond: () => new Promise((resolve) => { resolveOld = resolve; }) });
  el('infer-button').click();
  await flush();
  assert.equal(el('infer-button').classList.contains('busy'), true);
  assert.equal(el('infer-button').attributes['aria-busy'], 'true');
  el('clear-result').click();
  assert.equal(el('infer-button').classList.contains('busy'), false);
  assert.equal(el('infer-button').attributes['aria-busy'], 'false');

  let resolveNew;
  h.routes.push({ url: '/api/example', respond: () => new Promise((resolve) => { resolveNew = resolve; }) });
  el('example-button').click();
  await flush();
  assert.equal(el('example-button').attributes['aria-busy'], 'true');
  resolveOld(jsonResponse(result('live', 'old')));
  await flush();
  assert.equal(el('example-button').attributes['aria-busy'], 'true');
  assert.equal(h.pendingImages.length, 0, 'an invalidated response must not load images');
  resolveNew(jsonResponse(result('cached', 'new')));
  await completeImages(h);
  assert.equal(el('example-button').attributes['aria-busy'], 'false');
});

async function completeImages(harness, start = 0, failingIndex = -1, decodeFailure = false) {
  await flush();
  const images = harness.pendingImages.slice(start);
  assert.equal(images.length, 2, 'a result must prepare both images before replacing visible state');
  for (let i = 0; i < images.length; i += 1) {
    const image = images[i];
    if (i === failingIndex && !decodeFailure) image.onerror();
    else {
      image.onload();
      if (i === failingIndex) image.rejectDecode(new Error('bad image data'));
      else image.resolveDecode();
    }
    await flush();
  }
  await flush();
}

async function loadCachedResult(harness) {
  harness.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'cached', { evidence: { source: 'stored-run' } })),
  });
  harness.elements.get('example-button').click();
  await completeImages(harness);
}

test('a lost connection during inference provides recovery guidance and keeps the cached result', async () => {
  const h = createHarness();
  await flush();
  await loadCachedResult(h);
  const input = h.elements.get('input-viewport').children[0];
  const output = h.elements.get('output-viewport').children[0];
  h.routes.push({ url: '/api/infer', respond: () => { throw new TypeError('Failed to fetch'); } });
  h.elements.get('infer-button').click();
  await flush();
  assert.match(h.elements.get('error-box').textContent, /无法连接本地服务.*重新检查/);
  assert.match(h.elements.get('error-box').textContent, /图像仍对应上次结果/);
  assert.equal(h.elements.get('input-viewport').children[0], input);
  assert.equal(h.elements.get('output-viewport').children[0], output);
});

async function loadPannablePair(harness) {
  const inputViewport = harness.elements.get('input-viewport');
  const outputViewport = harness.elements.get('output-viewport');
  inputViewport.clientWidth = 100;
  inputViewport.clientHeight = 100;
  outputViewport.clientWidth = 100;
  outputViewport.clientHeight = 100;
  harness.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'pan-start')) });
  harness.elements.get('example-button').click();
  await flush();
  harness.pendingImages[0].naturalWidth = 384;
  harness.pendingImages[0].naturalHeight = 384;
  harness.pendingImages[1].naturalWidth = 384;
  harness.pendingImages[1].naturalHeight = 192;
  await completeImages(harness);
  for (let i = 0; i < 4; i += 1) harness.elements.get('zoom-in').click();
}

function translateOf(image) {
  const match = image.style.transform.match(/^translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)$/);
  assert.ok(match, `expected a rendered image transform, got ${image.style.transform}`);
  return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) };
}

function makeNpyFile(filename = 'research.npy', shape = [2, 2]) {
  const headerText = `{'descr': '<f4', 'fortran_order': False, 'shape': (${shape[0]}, ${shape[1]}), }`;
  const headerLength = shape[0] === 512 && shape[1] === 512
    ? 118
    : headerText.length + 1 + ((16 - ((10 + headerText.length + 1) % 16)) % 16);
  const padding = headerLength - headerText.length - 1;
  const header = Buffer.from(`${headerText}${' '.repeat(padding)}\n`, 'ascii');
  const dataOffset = 10 + header.length;
  const bytes = Buffer.alloc(dataOffset + shape[0] * shape[1] * 4);
  Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]).copy(bytes, 0);
  bytes.writeUInt16LE(header.length, 8);
  header.copy(bytes, 10);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < shape[0] * shape[1]; i += 1) view.setFloat32(dataOffset + i * 4, i / 10, true);
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { name: filename, size: bytes.length, arrayBuffer: async () => arrayBuffer.slice(0) };
}

function chooseResearchFile(harness, file = makeNpyFile()) {
  const input = harness.elements.get('research-file');
  input.files = [file];
  input.dispatch('change');
}

function confirmResearchDeclarations(harness) {
  for (const id of ['consent-rights', 'consent-deidentified', 'consent-orientation', 'consent-normalized']) {
    harness.elements.get(id).checked = true;
    harness.elements.get(id).dispatch('change');
  }
}

const researchResponse = (suffix = 'research') => jsonResponse({
  kind: 'research',
  input_png_base64: 'iVBORw0KGgo=',
  output_png_base64: 'iVBORw0KGgo=',
  message: `${suffix} result`,
  elapsed_seconds: 2,
  evidence: { model: 'local-model', input_shape: [2, 2] },
});

function latestSummaryPayload(harness) {
  const blob = harness.createdBlobUrls.map(({ blob }) => blob).findLast((candidate) => candidate.type.startsWith('application/json'));
  assert.ok(blob, 'clicking the summary download should create a JSON Blob');
  return JSON.parse(blob.parts.join(''));
}

const cachedSummaryEvidence = (extra = {}) => ({
  record_type: 'historical_cached',
  artifact_binding: 'The historical evidence record does not include hashes binding it to these cached PNGs.',
  model: 'BreizhCT SAM Synth CV_0',
  folds: 1,
  device: 'cpu',
  torch_version: '2.14.1+cu126',
  reported_elapsed_seconds: 13.25,
  test_time_augmentation: false,
  padding: '512x512, bottom/right, normalized value -1',
  limitations: 'Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use.',
  ...extra,
});

test('does not replace either image until both images load and decode', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'first')) });
  h.elements.get('example-button').click();
  await flush();
  assert.equal(h.pendingImages.length, 2);
  assert.equal(h.elements.get('input-viewport').children.length, 0);
  assert.equal(h.elements.get('output-viewport').children.length, 0);
  h.pendingImages[0].onload();
  h.pendingImages[0].resolveDecode();
  await flush();
  assert.equal(h.elements.get('input-viewport').children.length, 0);
  assert.equal(h.elements.get('output-viewport').children.length, 0);
  h.pendingImages[1].onload();
  h.pendingImages[1].resolveDecode();
  await flush();
  assert.equal(h.elements.get('input-viewport').children[0].src, 'http://local.test/api/artifact/first-input');
  assert.equal(h.elements.get('output-viewport').children[0].src, 'http://local.test/api/artifact/first-output');
});

test('rejects a response kind mismatch without displaying its images', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('live', 'wrong-kind')) });
  h.elements.get('example-button').click();
  await flush();
  assert.equal(h.pendingImages.length, 0);
  assert.equal(h.elements.get('result-type').hidden, true);
  assert.match(h.elements.get('error-box').textContent, /响应类型不匹配/);
});

test('preserves the complete cached result and its mode label when a later image fails', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  await loadCachedResult(h);
  const before = {
    input: h.elements.get('input-viewport').children[0],
    output: h.elements.get('output-viewport').children[0],
    inputCaption: h.elements.get('input-caption').textContent,
    outputCaption: h.elements.get('output-caption').textContent,
    mode: h.elements.get('result-type').textContent,
    subtitle: h.elements.get('result-subtitle').textContent,
    elapsed: h.elements.get('elapsed').textContent,
    evidence: h.elements.get('evidence-raw').textContent,
  };
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'broken')) });
  h.elements.get('example-button').click();
  await completeImages(h, 2, 1);
  assert.equal(h.elements.get('input-viewport').children[0], before.input);
  assert.equal(h.elements.get('output-viewport').children[0], before.output);
  assert.equal(h.elements.get('input-caption').textContent, before.inputCaption);
  assert.equal(h.elements.get('output-caption').textContent, before.outputCaption);
  assert.equal(h.elements.get('result-type').textContent, before.mode);
  assert.equal(h.elements.get('result-subtitle').textContent, before.subtitle);
  assert.equal(h.elements.get('elapsed').textContent, before.elapsed);
  assert.equal(h.elements.get('evidence-raw').textContent, before.evidence);
  assert.equal(h.elements.get('result-type').hidden, false);
  assert.match(h.elements.get('error-box').textContent, /图像仍对应上次结果/);
});

test('preserves the prior result when an image fails to decode', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  await loadCachedResult(h);
  const oldInput = h.elements.get('input-viewport').children[0];
  const oldOutput = h.elements.get('output-viewport').children[0];
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'undecodable')) });
  h.elements.get('example-button').click();
  await completeImages(h, 2, 1, true);
  assert.equal(h.elements.get('input-viewport').children[0], oldInput);
  assert.equal(h.elements.get('output-viewport').children[0], oldOutput);
  assert.equal(h.elements.get('result-type').textContent, '缓存示例（非本次推理）');
  assert.match(h.elements.get('error-box').textContent, /影像解码失败/);
});

test('marks cached and live results distinctly and sends the live request header', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  await loadCachedResult(h);
  assert.equal(h.elements.get('result-type').textContent, '缓存示例（非本次推理）');
  assert.equal(h.elements.get('result-type').className, 'result-type cached');
  assert.equal(h.elements.get('output-caption').textContent, '已保存的模型合成结果');

  h.routes.push({
    url: '/api/infer',
    respond: () => jsonResponse(result('live', 'live', { elapsed_seconds: 1.25 })),
  });
  const priorImages = h.pendingImages.length;
  h.elements.get('infer-button').click();
  await completeImages(h, priorImages);
  assert.equal(h.elements.get('result-type').textContent, '本次模型推理');
  assert.equal(h.elements.get('result-type').className, 'result-type live');
  assert.equal(h.elements.get('input-caption').textContent, '公开 I-SPY 2 增强前样本');
  assert.equal(h.elements.get('output-caption').textContent, '当前模型生成的合成结果');
  assert.equal(h.elements.get('elapsed').textContent, '显示结果的服务报告耗时 1.25 秒');
  const inferRequest = h.requests.find((request) => request.url === '/api/infer');
  assert.equal(inferRequest.options.method, 'POST');
  assert.equal(inferRequest.options.headers['X-OpenL-Request'], '1');
});

test('pending and failed requests keep the displayed result timing clearly labeled', async () => {
  const h = createHarness();
  const liveRoute = { url: '/api/infer', respond: () => jsonResponse(result('live', 'first', { elapsed_seconds: 1.25 })) };
  h.routes.push(liveRoute);
  h.elements.get('infer-button').click();
  await completeImages(h);
  let rejectPending;
  liveRoute.respond = () => new Promise((_resolve, reject) => { rejectPending = reject; });
  h.elements.get('infer-button').click();
  await flush();
  assert.match(h.elements.get('result-message').textContent, /当前影像仍为上一次成功结果/);
  assert.equal(h.elements.get('elapsed').textContent, '显示结果的服务报告耗时 1.25 秒');
  rejectPending(new Error('connection failed'));
  await flush();
  assert.match(h.elements.get('error-box').textContent, /图像仍对应上次结果/);
  assert.equal(h.elements.get('elapsed').textContent, '显示结果的服务报告耗时 1.25 秒');
});

test('research readiness explains missing file, declarations, availability and busy state', async () => {
  const h = createHarness();
  await flush();
  const el = (id) => h.elements.get(id);
  assert.match(el('research-readiness').textContent, /选择一个 NPY 文件.*剩余 4 项/);
  chooseResearchFile(h, makeNpyFile('sample.npy'));
  assert.match(el('research-file-status').textContent, /sample\.npy.*字节/);
  assert.match(el('research-readiness').textContent, /剩余 4 项/);
  el('consent-rights').checked = true;
  el('consent-rights').dispatch('change');
  assert.match(el('research-readiness').textContent, /剩余 3 项/);
  confirmResearchDeclarations(h);
  assert.match(el('research-readiness').textContent, /已满足运行条件.*运行前检查/);

  let resolveRun;
  h.routes.push({ url: '/api/infer', respond: () => new Promise((resolve) => { resolveRun = resolve; }) });
  el('infer-button').click();
  assert.match(el('research-readiness').textContent, /任务进行中/);
  resolveRun(jsonResponse({ message: 'test failure' }, false, 500));
  await flush();
  assert.match(el('research-readiness').textContent, /已满足运行条件/);

  h.routes[0].respond = () => { throw new Error('offline'); };
  h.routes[1].respond = () => { throw new Error('offline'); };
  el('refresh-status').click();
  await flush();
  assert.match(el('research-readiness').textContent, /研究推理环境尚不可用.*重新检查/);
  assert.equal(el('research-button').disabled, true);
});

test('requires a selected NPY and all declarations before local research inference', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  h.routes.push({ url: '/api/research/infer', respond: () => researchResponse() });
  await flush();

  chooseResearchFile(h);
  const button = h.elements.get('research-button');
  assert.equal(button.disabled, true, 'choosing a file alone must not enable sending');
  for (const id of ['consent-rights', 'consent-deidentified', 'consent-orientation', 'consent-normalized']) {
    h.elements.get(id).checked = true;
    h.elements.get(id).dispatch('change');
  }
  assert.equal(button.disabled, false, `all four declarations plus a file enable the action (status=${h.elements.get('model-state').textContent}, message=${h.elements.get('model-message').textContent}, requests=${JSON.stringify(h.requests)}, file=${h.elements.get('research-file').files.length}, checked=${['consent-rights', 'consent-deidentified', 'consent-orientation', 'consent-normalized'].map((id) => h.elements.get(id).checked).join(',')})`);

  chooseResearchFile(h);
  assert.equal(button.disabled, true, 'choosing a new file resets earlier declarations');
  assert.equal(h.elements.get('consent-rights').checked, false);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await new Promise((resolve) => setImmediate(resolve));
  await flush();
  assert.equal(h.pendingImages.length, 2, `both returned PNGs must be prepared together (${h.elements.get('error-box').textContent}; requests=${JSON.stringify(h.requests)})`);
  assert.equal(h.elements.get('input-viewport').children.length, 0);
  await completeImages(h);

  const request = h.requests.find((item) => item.url === '/api/research/infer');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers['X-OpenL-Request'], '1');
  assert.equal(request.options.headers['X-OpenL-Input'], 'normalized-f32-v1');
  assert.equal(request.options.headers['Content-Type'], 'application/octet-stream');
  assert.ok(request.options.body instanceof ArrayBuffer, 'send the original NPY bytes');
  assert.equal(h.elements.get('result-type').textContent, '自选研究输入');
  assert.equal(h.elements.get('result-type').className, 'result-type research');
  assert.equal(h.elements.get('input-heading').textContent, '自选研究输入');
  assert.match(h.elements.get('input-caption').textContent, /2 × 2/);
  assert.match(h.elements.get('result-subtitle').textContent, /程序无法验证/);
  assert.equal(h.elements.get('output-caption').textContent, '模型合成结果 · 非真实增强扫描');
  assert.equal(h.createdBlobUrls.length, 2);
  assert.ok(h.createdBlobUrls.every(({ blob }) => blob.type === 'image/png'));
  assert.deepEqual(h.revokedBlobUrls, [], 'visible research result URLs remain valid');
});

test('rejects malformed research files before sending and keeps research output local', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  await flush();
  chooseResearchFile(h, makeNpyFile('not-an-array.png'));
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.equal(h.requests.some((item) => item.url === '/api/research/infer'), false);
  assert.match(h.elements.get('error-box').textContent, /扩展名为 \.npy/);
  assert.equal(h.elements.get('research-error').hidden, false);
  assert.match(h.elements.get('research-error').textContent, /扩展名为 \.npy/);

  chooseResearchFile(h, {
    name: 'wrong-magic.npy',
    size: 12,
    arrayBuffer: async () => new ArrayBuffer(12),
  });
  assert.equal(h.elements.get('research-error').hidden, true, 'new file clears the form error');
  assert.equal(h.elements.get('research-error').textContent, '');
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.equal(h.requests.some((item) => item.url === '/api/research/infer'), false);
  assert.match(h.elements.get('error-box').textContent, /不是有效的 NumPy/);
  chooseResearchFile(h, makeNpyFile('constant.npy', [1, 1]));
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.match(h.elements.get('error-box').textContent, /所有数值相同/);
  assert.match(h.elements.get('research-error').textContent, /所有数值相同/);
  h.elements.get('clear-result').click();
  assert.equal(h.elements.get('research-error').hidden, true, 'clear also clears the form error');
  assert.equal(h.elements.get('research-error').textContent, '');
  assert.equal(h.requests.some((item) => item.url === '/api/research/infer'), false);
  assert.ok(h.requests.every(({ url }) => url.startsWith('/api/')), 'the harness must not issue external requests');
});

test('keeps the previous result after a research image failure and revokes temporary URLs', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/status', respond: status });
  await loadCachedResult(h);
  const oldPair = [
    h.elements.get('input-viewport').children[0],
    h.elements.get('output-viewport').children[0],
  ];
  const oldMode = h.elements.get('result-type').textContent;

  h.routes.push({ url: '/api/research/infer', respond: () => researchResponse('first') });
  chooseResearchFile(h);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await completeImages(h, 2);
  assert.equal(h.elements.get('result-type').textContent, '自选研究输入');
  const researchPair = [
    h.elements.get('input-viewport').children[0],
    h.elements.get('output-viewport').children[0],
  ];
  assert.notEqual(researchPair[0], oldPair[0]);
  assert.equal(h.elements.get('input-heading').textContent, '自选研究输入');
  assert.equal(h.elements.get('output-heading').textContent, '自选研究 · 模型合成');
  assert.deepEqual(h.revokedBlobUrls, [], 'the committed pair must keep its Blob URLs');

  h.routes.push({ url: '/api/research/infer', respond: () => researchResponse('broken') });
  chooseResearchFile(h);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await completeImages(h, 4, 1);
  assert.equal(h.elements.get('input-viewport').children[0], researchPair[0]);
  assert.equal(h.elements.get('output-viewport').children[0], researchPair[1]);
  assert.equal(h.elements.get('result-type').textContent, '自选研究输入');
  assert.equal(oldMode, '缓存示例（非本次推理）');
  assert.equal(h.revokedBlobUrls.length, 2, 'temporary URLs from the failed pair must be revoked');
  assert.match(h.elements.get('error-box').textContent, /图像仍对应上次结果/);
  assert.equal(h.elements.get('research-error').hidden, false, 'failed research images are reported in the form');

  h.elements.get('clear-result').click();
  assert.equal(h.revokedBlobUrls.length, 4, 'clearing a committed result revokes its URLs');
  assert.equal(h.elements.get('research-file').files.length, 0);
  assert.equal(h.elements.get('consent-rights').checked, false);
  assert.equal(h.elements.get('result-type').hidden, true);
  assert.equal(h.elements.get('research-error').hidden, true);
});

test('research form shows a service error and clears it when the same file is retried successfully', async () => {
  const h = createHarness();
  await flush();
  const route = { url: '/api/research/infer', respond: () => jsonResponse({ message: 'research failed' }, false, 500) };
  h.routes.push(route);
  chooseResearchFile(h);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.equal(h.elements.get('research-error').hidden, false);
  assert.match(h.elements.get('research-error').textContent, /研究推理失败/);
  assert.equal(h.elements.get('error-box').hidden, false);

  route.respond = () => researchResponse();
  h.elements.get('research-button').click();
  assert.equal(h.elements.get('research-error').hidden, true, 'retry clears stale form error immediately');
  await completeImages(h);
  assert.equal(h.elements.get('research-error').hidden, true);
  assert.equal(h.elements.get('result-type').textContent, '自选研究输入');
});

test('unsupported NPY minor versions leave the cached result intact and are not sent', async () => {
  const h = createHarness();
  await loadCachedResult(h);
  const oldInput = h.elements.get('input-viewport').children[0];
  const oldOutput = h.elements.get('output-viewport').children[0];
  const file = makeNpyFile();
  const buffer = await file.arrayBuffer();
  new Uint8Array(buffer)[7] = 1;
  chooseResearchFile(h, { ...file, arrayBuffer: async () => buffer });
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.match(h.elements.get('error-box').textContent, /仅支持 NPY 版本/);
  assert.equal(h.requests.some((request) => request.url === '/api/research/infer'), false);
  assert.equal(h.elements.get('input-viewport').children[0], oldInput);
  assert.equal(h.elements.get('output-viewport').children[0], oldOutput);
  assert.equal(h.elements.get('result-type').textContent, '缓存示例（非本次推理）');
});

test('a first research response failure leaves the empty public-result state intact', async () => {
  const h = createHarness();
  await flush();
  h.routes.push({
    url: '/api/research/infer',
    respond: () => jsonResponse({
      kind: 'research',
      input_png_base64: 'iVBORw0KGgo=',
      output_png_base64: 'AA==',
    }),
  });
  chooseResearchFile(h);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.equal(h.pendingImages.length, 0);
  assert.equal(h.elements.get('input-viewport').children.length, 0);
  assert.equal(h.elements.get('output-viewport').children.length, 0);
  assert.equal(h.elements.get('result-type').hidden, true);
  assert.equal(h.elements.get('input-heading').textContent, '公开样本 · 增强前');
  assert.equal(h.createdBlobUrls.length, 1);
  assert.deepEqual(h.revokedBlobUrls, [h.createdBlobUrls[0].value]);
  assert.match(h.elements.get('error-box').textContent, /不是有效 PNG/);
});

test('discards a late research response after clearing and releases its Blob URLs', async () => {
  const h = createHarness();
  await flush();
  let releaseResearchResponse;
  h.routes.push({
    url: '/api/research/infer',
    respond: () => new Promise((resolve) => { releaseResearchResponse = resolve; }),
  });
  chooseResearchFile(h);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  await new Promise((resolve) => setImmediate(resolve));
  await flush();
  assert.equal(typeof releaseResearchResponse, 'function', `the request should be in flight (listener=${h.elements.get('research-button').listeners.get('click')?.length}, busy=${h.elements.get('research-button').attributes['aria-busy']}, disabled=${h.elements.get('research-button').disabled}, file=${h.elements.get('research-file').files.length}, checked=${['consent-rights', 'consent-deidentified', 'consent-orientation', 'consent-normalized'].map((id) => h.elements.get(id).checked).join(',')}, requests=${JSON.stringify(h.requests)}, error=${h.elements.get('error-box').textContent})`);

  h.elements.get('clear-result').click();
  assert.equal(h.elements.get('result-type').hidden, true);
  releaseResearchResponse(researchResponse('late'));
  await flush();
  assert.equal(h.pendingImages.length, 0, 'discarded responses must not create display images');
  assert.equal(h.elements.get('result-type').hidden, true, 'a cleared request must not repopulate results');
  assert.equal(h.elements.get('input-viewport').children.length, 1);
  assert.equal(h.elements.get('output-viewport').children.length, 1);
  assert.equal(h.elements.get('input-viewport').children[0].tagName, undefined, 'only the clear-state placeholder remains');
  assert.equal(h.createdBlobUrls.length, 0, 'a discarded response should not allocate Blob URLs');
  assert.equal(h.revokedBlobUrls.length, 0);
});

test('accepts the standard 512 by 512 float32 NPY size', async () => {
  const h = createHarness();
  await flush();
  h.routes.push({ url: '/api/research/infer', respond: () => researchResponse('large-array') });
  const file = makeNpyFile('full-size.npy', [512, 512]);
  assert.equal(file.size, 1_048_704);
  chooseResearchFile(h, file);
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  const request = h.requests.find((item) => item.url === '/api/research/infer');
  assert.ok(request, 'the maximum supported shape must pass local validation and reach the local inference route');
  assert.equal(h.elements.get('error-box').hidden, true);
  await completeImages(h);
  assert.match(h.elements.get('input-caption').textContent, /512 × 512/);
});

test('does not post an old array after its pending file read is cleared or replaced', async () => {
  async function pendingFileFlow(replaceFile) {
    const h = createHarness();
    await flush();
    let resolveRead;
    const slowFile = {
      name: 'pending.npy',
      size: 100,
      arrayBuffer: () => new Promise((resolve) => { resolveRead = resolve; }),
    };
    chooseResearchFile(h, slowFile);
    confirmResearchDeclarations(h);
    h.elements.get('research-button').click();
    assert.equal(h.elements.get('research-button').attributes['aria-busy'], 'true');
    await flush();
    assert.equal(typeof resolveRead, 'function');

    if (replaceFile) chooseResearchFile(h, makeNpyFile('replacement.npy'));
    else h.elements.get('clear-result').click();
    resolveRead(await makeNpyFile().arrayBuffer());
    await flush();
    assert.equal(h.requests.some((item) => item.url === '/api/research/infer'), false);
    assert.equal(h.elements.get('research-error').hidden, true, 'a stale file read cannot surface an error');
    if (replaceFile) {
      assert.equal(h.elements.get('research-file').files[0].name, 'replacement.npy');
      assert.equal(h.elements.get('consent-rights').checked, false);
    } else {
      assert.equal(h.elements.get('research-file').files.length, 0);
      assert.equal(h.elements.get('result-type').hidden, true);
    }
  }

  await pendingFileFlow(false);
  await pendingFileFlow(true);
});

test('research progress distinguishes local file validation from sending', async () => {
  const h = createHarness();
  await flush();
  let finishRead;
  chooseResearchFile(h, { name: 'pending.npy', size: 100,
    arrayBuffer: () => new Promise((resolve) => { finishRead = resolve; }) });
  confirmResearchDeclarations(h);
  h.routes.push({ url: '/api/research/infer', respond: () => new Promise(() => {}) });
  h.elements.get('research-button').click();
  assert.match(h.elements.get('result-message').textContent, /读取并检查研究数组/);
  assert.equal(h.requests.some((item) => item.url === '/api/research/infer'), false);
  finishRead(await makeNpyFile().arrayBuffer());
  await flush();
  assert.match(h.elements.get('result-message').textContent, /发送到本机服务/);
  assert.equal(h.requests.some((item) => item.url === '/api/research/infer'), true);
});

test('reports research-only service availability without marking the whole service unavailable', async () => {
  const h = createHarness();
  h.routes[0].respond = () => jsonResponse({
    model_ready: false,
    example_ready: false,
    research_ready: true,
    message: 'Research mode is ready.',
  });
  await flush();
  assert.notEqual(h.elements.get('model-badge').textContent, '不可用');
  assert.equal(h.elements.get('system-state').classList.contains('error'), false);
  chooseResearchFile(h);
  confirmResearchDeclarations(h);
  assert.equal(h.elements.get('research-button').disabled, false);
});

test('moves both images with pointer drag, clamps at the edge, and responds immediately on reversal', async () => {
  const h = createHarness();
  await flush();
  await loadPannablePair(h);
  const input = h.elements.get('input-viewport');
  const output = h.elements.get('output-viewport');
  const inputImage = input.children[0];
  const outputImage = output.children[0];

  input.dispatch('pointerdown', { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 10, clientY: 20 });
  input.dispatch('pointermove', { pointerId: 7, clientX: 30, clientY: 40 });
  assert.equal(translateOf(inputImage).x, 20, 'moving the pointer right moves the image right');
  assert.equal(translateOf(inputImage).y, 20, 'moving the pointer down moves the image down');
  assert.equal(translateOf(outputImage).x, 20, 'the other image follows the same pan fraction');
  assert.equal(translateOf(outputImage).y, 0, 'each image uses its own available vertical travel');
  assert.match(h.elements.get('pan-position').textContent, /横 40% · 纵 40%/);

  input.dispatch('pointermove', { pointerId: 7, clientX: 1000, clientY: 1000 });
  assert.equal(translateOf(inputImage).x, 50, 'movement is clamped to the image edge');
  assert.equal(translateOf(inputImage).y, 50);
  input.dispatch('pointermove', { pointerId: 7, clientX: 990, clientY: 990 });
  assert.ok(translateOf(inputImage).x < 50, 'a small reverse move leaves the edge without drag hysteresis');
  assert.ok(translateOf(inputImage).y < 50);
  input.dispatch('pointerup', { pointerId: 7 });
  assert.equal(input.hasPointerCapture(7), false, 'pointer capture ends on release');
});

test('keeps pan synchronized through arrow keys and recalculates pixel offsets after resize', async () => {
  const h = createHarness();
  await flush();
  await loadPannablePair(h);
  const input = h.elements.get('input-viewport');
  const output = h.elements.get('output-viewport');
  const inputImage = input.children[0];
  const outputImage = output.children[0];

  const left = output.dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(left.defaultPrevented, true);
  assert.equal(translateOf(inputImage).x, 5);
  assert.equal(translateOf(outputImage).x, 5);
  const down = input.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(down.defaultPrevented, true);
  assert.equal(translateOf(inputImage).y, -5);
  assert.equal(translateOf(outputImage).y, 0);
  const beforeResize = h.elements.get('pan-position').textContent;
  const beforePixels = translateOf(inputImage);

  input.clientWidth = 200;
  input.clientHeight = 120;
  output.clientWidth = 160;
  output.clientHeight = 80;
  for (const listener of h.windowListeners.get('resize') || []) listener();
  assert.equal(h.elements.get('pan-position').textContent, beforeResize, 'resize preserves the shared relative pan');
  assert.notDeepEqual(translateOf(inputImage), beforePixels, 'pixel offset is recalculated for the new viewport dimensions');
  assert.equal(translateOf(inputImage).x, 2);
  assert.equal(translateOf(inputImage).y, -6);
  assert.equal(translateOf(outputImage).x, 8);
  assert.equal(translateOf(outputImage).y, -4);
});

test('resets pan only after a successful result change and preserves it after failure', async () => {
  const h = createHarness();
  await flush();
  await loadPannablePair(h);
  const input = h.elements.get('input-viewport');
  input.dispatch('keydown', { key: 'ArrowLeft' });
  const beforeFailure = {
    position: h.elements.get('pan-position').textContent,
    inputTransform: input.children[0].style.transform,
    outputTransform: h.elements.get('output-viewport').children[0].style.transform,
  };
  h.routes.push({ url: '/api/infer', respond: () => jsonResponse(result('cached', 'wrong-kind')) });
  h.elements.get('infer-button').click();
  await flush();
  assert.equal(h.elements.get('pan-position').textContent, beforeFailure.position);
  assert.equal(input.children[0].style.transform, beforeFailure.inputTransform);
  assert.equal(h.elements.get('output-viewport').children[0].style.transform, beforeFailure.outputTransform);

  const oldCount = h.pendingImages.length;
  h.routes.find((route) => route.url === '/api/example').respond = () => jsonResponse(result('cached', 'successfully-swapped'));
  h.elements.get('example-button').click();
  await completeImages(h, oldCount);
  assert.match(h.elements.get('download-input').href, /successfully-swapped-input/);
  assert.equal(h.elements.get('pan-position').textContent, '居中');
  assert.equal(h.elements.get('zoom-level').textContent, '100%');
  assert.equal(translateOf(input.children[0]).x, 0);
  assert.equal(translateOf(input.children[0]).y, 0);
  assert.equal(translateOf(h.elements.get('output-viewport').children[0]).x, 0);
});

test('labels cache evidence as historical, keeps historical time out of current elapsed, and shows PNG binding limits', async () => {
  const h = createHarness();
  h.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'history', {
      evidence_status: 'available',
      elapsed_seconds: 999,
      evidence: {
        record_type: 'historical_cached',
        reported_elapsed_seconds: 13.25,
        source_sha256: 'source-hash',
        model_sha256: 'model-hash',
        model: 'cached-model',
        folds: 1,
        artifact_binding: 'The historical evidence record does not include hashes binding it to these cached PNGs.',
      },
    })),
  });
  h.elements.get('example-button').click();
  await completeImages(h);
  assert.equal(h.elements.get('result-type').textContent, '缓存示例（非本次推理）');
  assert.equal(h.elements.get('evidence-title').textContent, '缓存历史技术详情');
  assert.equal(h.elements.get('elapsed').textContent, '', 'cached timing is not presented as a current inference duration');
  assert.match(h.elements.get('evidence-status-note').textContent, /缓存示例与历史记录分别保存；载入示例不是新推理/);
  assert.match(h.elements.get('evidence-status-note').textContent, /13\.25 秒是历史耗时/);
  assert.match(h.elements.get('evidence-status-note').textContent, /历史记录未包含与当前缓存 PNG 绑定的哈希，无法据此核验图与记录的对应关系。/);
  const summary = h.elements.get('evidence-summary').children.map((item) => item.textContent).join(' | ');
  assert.match(summary, /历史报告耗时（秒）：13\.25/);
  assert.match(summary, /来源 SHA-256：source-hash/);
  assert.match(summary, /模型 SHA-256：model-hash/);
  assert.match(summary, /图像关联说明：历史记录未包含与当前缓存 PNG 绑定的哈希，无法据此核验图与记录的对应关系。/);
  assert.match(h.elements.get('evidence-raw').textContent, /"record_type": "historical_cached"/);
  assert.match(h.elements.get('evidence-raw').textContent, /The historical evidence record does not include hashes binding it to these cached PNGs\./);
  assert.doesNotMatch(h.elements.get('evidence-raw').textContent, /snapshot_id|inference_run_id/);
});

test('keeps cached images visible and explains missing history when cache evidence is unavailable', async () => {
  const h = createHarness();
  h.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'without-history', {
      evidence_status: 'unavailable',
      evidence: null,
    })),
  });
  h.elements.get('example-button').click();
  await completeImages(h);
  assert.equal(h.elements.get('input-viewport').children.length, 1);
  assert.equal(h.elements.get('output-viewport').children.length, 2);
  assert.equal(h.elements.get('result-type').textContent, '缓存示例（非本次推理）');
  assert.equal(h.elements.get('result-evidence').hidden, true);
  assert.equal(h.elements.get('download-summary').disabled, true);
  assert.equal(h.createdBlobUrls.some(({ blob }) => blob.type.startsWith('application/json')), false);
  assert.equal(h.elements.get('evidence-status-note').hidden, false);
  assert.match(h.elements.get('evidence-status-note').textContent, /缓存影像仍可显示/);
  assert.match(h.elements.get('evidence-status-note').textContent, /没有本次新推理记录/);
});

test('overlay follows zoom, resets on clear and is disabled for mismatched dimensions', async () => {
  const h = createHarness();
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'overlay')) });
  h.elements.get('example-button').click();
  await completeImages(h);
  const output = h.elements.get('output-viewport');
  const slider = h.elements.get('overlay-amount');
  const overlay = output.children[1];
  assert.equal(slider.disabled, false);
  assert.equal(overlay.src, h.elements.get('input-viewport').children[0].src);
  slider.value = '65';
  slider.dispatch('input');
  assert.equal(overlay.style.opacity, '0.65');
  assert.equal(h.elements.get('overlay-value').textContent, '65%');
  assert.equal(h.elements.get('output-heading').textContent, '输入与合成 · 叠加对照');
  assert.match(h.elements.get('output-caption').textContent, /输入叠加 65%/);
  assert.equal(output.children[0].alt, '合成影像叠加 65% 输入影像');
  slider.value = '100';
  slider.dispatch('input');
  assert.equal(h.elements.get('output-heading').textContent, '输入影像 · 叠加对照');
  assert.equal(h.elements.get('output-caption').textContent, '当前显示输入影像');
  assert.equal(output.children[0].alt, '输入影像的叠加对照');
  slider.value = '0';
  slider.dispatch('input');
  assert.equal(h.elements.get('output-heading').textContent, '缓存模型合成结果');
  assert.equal(h.elements.get('output-caption').textContent, '已保存的模型合成结果');
  assert.equal(output.children[0].alt, '模型合成影像结果');
  h.elements.get('zoom-in').click();
  assert.equal(overlay.style.transform, output.children[0].style.transform);
  h.elements.get('clear-result').click();
  assert.equal(slider.disabled, true);
  assert.equal(slider.value, '0');
  assert.equal(output.children.length, 1);

  h.elements.get('example-button').click();
  await flush();
  h.pendingImages[3].naturalWidth = 256;
  await completeImages(h, 2);
  assert.equal(slider.disabled, true);
  assert.equal(output.children.length, 1);
  assert.match(h.elements.get('overlay-note').textContent, /尺寸不同/);
});

test('display adjustments synchronize both views and reset without changing image downloads', async () => {
  const h = createHarness();
  const e = (id) => h.elements.get(id);
  h.routes.push({ url: '/api/example', respond: () => jsonResponse(result('cached', 'display')) });
  assert.equal(e('display-brightness').disabled, true);
  e('example-button').click();
  await completeImages(h);
  const inputUrl = e('download-input').href;
  const outputUrl = e('download-output').href;
  e('display-brightness').value = '120';
  e('display-brightness').dispatch('input');
  e('display-contrast').value = '80';
  e('display-contrast').dispatch('input');
  assert.equal(e('brightness-value').textContent, '120%');
  assert.equal(e('contrast-value').textContent, '80%');
  assert.equal(e('input-viewport').style.filter, 'brightness(120%) contrast(80%)');
  assert.equal(e('output-viewport').style.filter, e('input-viewport').style.filter);
  assert.equal(e('download-input').href, inputUrl);
  assert.equal(e('download-output').href, outputUrl);
  e('display-reset').click();
  assert.equal(e('input-viewport').style.filter, 'brightness(100%) contrast(100%)');
  assert.equal(e('display-contrast').value, '100');
  e('clear-result').click();
  assert.equal(e('display-brightness').disabled, true);
  assert.equal(e('display-contrast').disabled, true);
  assert.equal(e('display-reset').disabled, true);
});

test('shows live inference and snapshot identifiers under separate labels', async () => {
  const h = createHarness();
  h.routes.push({
    url: '/api/infer',
    respond: () => jsonResponse(result('live', 'live-evidence', {
      elapsed_seconds: 1.75,
      evidence_status: 'available',
      evidence: {
        inference_run_id: '0123456789abcdef0123456789abcdef',
        snapshot_id: 'server-snapshot-uuid',
        artifact_binding: 'These PNGs are immutable server snapshots copied from this inference run.',
      },
    })),
  });
  h.elements.get('infer-button').click();
  await completeImages(h);
  assert.equal(h.elements.get('result-type').textContent, '本次模型推理');
  assert.equal(h.elements.get('elapsed').textContent, '显示结果的服务报告耗时 1.75 秒');
  const summary = h.elements.get('evidence-summary').children.map((item) => item.textContent).join(' | ');
  assert.match(summary, /推理运行 ID：0123456789abcdef0123456789abcdef/);
  assert.match(summary, /服务端快照 ID：server-snapshot-uuid/);
  assert.match(h.elements.get('evidence-raw').textContent, /"inference_run_id"/);
  assert.match(h.elements.get('evidence-raw').textContent, /"snapshot_id"/);
  assert.doesNotMatch(summary, /运行 ID：server-snapshot-uuid/);
  assert.equal(h.elements.get('evidence-status-note').textContent, '这组 PNG 是本次推理输出的不可变服务端快照。');
  assert.match(summary, /图像关联说明：这组 PNG 是本次推理输出的不可变服务端快照。/);
  assert.match(h.elements.get('evidence-raw').textContent, /These PNGs are immutable server snapshots copied from this inference run\./);
});

test('preserves unknown artifact-binding text instead of guessing a translation', async () => {
  const h = createHarness();
  const unknownBinding = 'PNG revision may differ from the historical record; operator review required.';
  h.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'unknown-binding', {
      evidence_status: 'available',
      evidence: { record_type: 'historical_cached', artifact_binding: unknownBinding },
    })),
  });
  h.elements.get('example-button').click();
  await completeImages(h);
  const summary = h.elements.get('evidence-summary').children.map((item) => item.textContent).join(' | ');
  assert.ok(summary.includes(`图像关联说明：${unknownBinding}`));
  assert.ok(h.elements.get('evidence-status-note').textContent.includes(unknownBinding));
  assert.match(h.elements.get('evidence-status-note').textContent, /缓存示例与历史记录分别保存；载入示例不是新推理/);
  assert.equal(h.elements.get('evidence-raw').textContent, JSON.stringify({
    record_type: 'historical_cached',
    artifact_binding: unknownBinding,
  }, null, 2));
});

test('copies only the vetted technical summary and handles clipboard failure', async () => {
  const writes = [];
  let rejectCopy = false;
  const h = createHarness({ clipboard: { writeText: async (text) => {
    if (rejectCopy) throw new Error('denied');
    writes.push(text);
  } } });
  h.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'copy', {
      evidence_status: 'available',
      evidence: cachedSummaryEvidence({ file_path: 'D:/private/patient.npy', source_sha256: 'PRIVATE_HASH' }),
    })),
  });
  h.elements.get('example-button').click();
  await completeImages(h);
  assert.equal(h.elements.get('copy-summary').disabled, false);
  h.elements.get('copy-summary').click();
  await flush();
  assert.equal(JSON.parse(writes[0]).kind, 'historical_cached');
  assert.doesNotMatch(writes[0], /patient|PRIVATE_HASH/);
  assert.match(h.elements.get('summary-download-status').textContent, /已复制/);
  rejectCopy = true;
  h.elements.get('copy-summary').click();
  await flush();
  assert.match(h.elements.get('summary-download-status').textContent, /复制失败.*下载/);
  h.elements.get('clear-result').click();
  assert.equal(h.elements.get('copy-summary').disabled, true);
});

test('downloads a strict cache-summary whitelist and preserves the prior summary across failure', async () => {
  const h = createHarness();
  const injectedFilename = 'private_sample.npy';
  h.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'summary-cache', {
      evidence_status: 'available',
      evidence: cachedSummaryEvidence({
        model: injectedFilename,
        torch_version: 'private-sample.npy',
        source_sha256: 'SENSITIVE_SOURCE_HASH',
        model_sha256: 'SENSITIVE_MODEL_HASH',
        input_shape: [512, 512],
        window: 'SENSITIVE_WINDOW',
        file_path: 'D:/private/patient.npy',
        input_url: '/api/artifact/private-token',
        pixels: [1, 2, 3],
        run_id: 'GENERIC_RUN_ID',
        snapshot_id: 'GENERIC_SNAPSHOT_ID',
      }),
    })),
  });
  h.elements.get('example-button').click();
  await completeImages(h);
  assert.equal(h.elements.get('download-summary').disabled, false);
  const requestsBeforeDownload = h.requests.length;
  h.elements.get('download-summary').click();
  assert.equal(h.requests.length, requestsBeforeDownload, 'summary export must not send another request');
  assert.equal(h.elements.get('summary-download-anchor').clickCount, 1);
  assert.equal(h.elements.get('summary-download-anchor').download, 'openl-historical_cached-technical-summary.json');
  const firstSummaryUrl = h.elements.get('summary-download-anchor').href;
  const cachePayload = latestSummaryPayload(h);
  assert.deepEqual(cachePayload, {
    kind: 'historical_cached',
    artifact_binding_note: '历史记录未包含与当前缓存 PNG 绑定的哈希，无法据此核验图与记录的对应关系。',
    folds: 1,
    device: 'cpu',
    reported_elapsed_seconds: 13.25,
    test_time_augmentation: false,
    padding_note: '填充到 512×512；右侧和底部补 -1（归一化空间）。',
    limitations: '单切片按几何位置选取，未与配对目标验证；DICOM 转换不同于官方数据流程；不可用于临床。',
  });
  assert.equal(JSON.stringify(cachePayload).includes(injectedFilename), false);
  assert.equal(JSON.stringify(cachePayload).includes('SENSITIVE_SOURCE_HASH'), false);
  assert.equal(JSON.stringify(cachePayload).includes('SENSITIVE_MODEL_HASH'), false);
  assert.equal(JSON.stringify(cachePayload).includes('D:/private'), false);

  let finishInfer;
  h.routes.push({ url: '/api/infer', respond: () => new Promise((resolve) => { finishInfer = resolve; }) });
  h.elements.get('infer-button').click();
  await flush();
  assert.match(h.elements.get('summary-download-status').textContent, /新请求处理中.*上一次成功结果/);
  h.elements.get('download-summary').click();
  assert.match(h.elements.get('summary-download-status').textContent, /当前显示结果的摘要.*仍在处理/);
  assert.deepEqual(latestSummaryPayload(h), cachePayload);
  finishInfer(jsonResponse(result('cached', 'wrong-kind')));
  await flush();
  assert.equal(h.elements.get('download-summary').disabled, false, 'failed inference must keep the last successful summary');
  assert.match(h.elements.get('error-box').textContent, /图像和摘要仍对应上次结果/);
  h.elements.get('download-summary').click();
  assert.deepEqual(latestSummaryPayload(h), cachePayload);
  assert.equal(h.revokedBlobUrls.includes(firstSummaryUrl), false, 'failure does not revoke the last good summary URL');

  h.elements.get('clear-result').click();
  assert.equal(h.elements.get('download-summary').disabled, true);
  assert.equal(h.elements.get('summary-download-status').textContent, '');
  assert.equal(h.elements.get('summary-download-anchor').href, '');
  assert.ok(h.revokedBlobUrls.includes(firstSummaryUrl), 'clear revokes the outstanding summary URL');
});

test('downloads research summaries without identifiers, dimensions, paths, hashes, or image data', async () => {
  const h = createHarness();
  await flush();
  const privateFilename = 'patient_04_private.npy';
  h.routes.push({
    url: '/api/research/infer',
    respond: () => jsonResponse({
      kind: 'research',
      input_png_base64: 'iVBORw0KGgo=',
      output_png_base64: 'iVBORw0KGgo=',
      evidence_status: 'available',
      evidence: {
        model: 'BreizhCT SAM Synth CV_0',
        folds: 1,
        test_time_augmentation: false,
        device: 'cuda:0',
        elapsed_seconds: 4.125,
        input_shape: [512, 512],
        image_size: '512x512',
        window: 'private-window-level',
        filename: privateFilename,
        file_path: 'D:/private/patient_04_private.npy',
        source_sha256: 'PRIVATE_SOURCE_HASH',
        model_sha256: 'PRIVATE_MODEL_HASH',
        inference_run_id: '0123456789abcdef0123456789abcdef',
        snapshot_id: 'fedcba9876543210fedcba9876543210',
        input_png_base64: 'SENSITIVE_PIXELS',
        artifact_binding: 'PRIVATE_BINDING',
      },
    }),
  });
  chooseResearchFile(h, makeNpyFile(privateFilename));
  confirmResearchDeclarations(h);
  h.elements.get('research-button').click();
  await flush();
  assert.equal(h.pendingImages.length, 2, `research input should return its image pair (error=${h.elements.get('error-box').textContent}, status=${h.elements.get('summary-download-status').textContent})`);
  await completeImages(h);
  assert.equal(h.elements.get('download-summary').disabled, false);
  assert.ok(h.elements.get('evidence-summary').children.some((item) => item.textContent === '测试时增强：未启用'));
  h.elements.get('download-summary').click();
  assert.equal(h.elements.get('summary-download-anchor').download, 'openl-research-technical-summary.json');
  const payload = latestSummaryPayload(h);
  assert.deepEqual(payload, {
    kind: 'research',
    model: 'BreizhCT SAM Synth CV_0',
    folds: 1,
    test_time_augmentation: false,
    device_type: 'cuda',
    elapsed_seconds: 4.125,
    limitations: '授权、去标识、方向和医学有效性未验证；研究输出仅供研究，非临床用途。',
  });
  for (const sensitive of [privateFilename, '512', 'private-window-level', 'D:/private', 'PRIVATE_SOURCE_HASH', 'PRIVATE_MODEL_HASH', '0123456789abcdef', 'fedcba9876543210', 'SENSITIVE_PIXELS']) {
    assert.equal(JSON.stringify(payload).includes(sensitive), false, `research summary must not include ${sensitive}`);
  }
});

test('downloads live run and snapshot IDs separately and filters a generic run ID', async () => {
  const h = createHarness();
  h.routes.push({
    url: '/api/infer',
    respond: () => jsonResponse(result('live', 'summary-live', {
      elapsed_seconds: 1.75,
      evidence_status: 'available',
      evidence: {
        inference_run_id: '0123456789ABCDEF0123456789ABCDEF',
        snapshot_id: 'FEDCBA9876543210FEDCBA9876543210',
        run_id: 'GENERIC_RUN_SHOULD_NOT_EXPORT',
        model: 'BreizhCT SAM Synth CV_0',
        folds: 1,
        test_time_augmentation: false,
        device: 'cpu',
        elapsed_seconds: 1.75,
        artifact_binding: 'These PNGs are immutable server snapshots copied from this inference run.',
        source_sha256: 'PRIVATE_SOURCE_HASH',
        image_path: 'D:/private/live.png',
      },
    })),
  });
  h.elements.get('infer-button').click();
  await completeImages(h);
  assert.equal(h.elements.get('download-summary').disabled, false);
  h.elements.get('download-summary').click();
  const payload = latestSummaryPayload(h);
  assert.deepEqual(payload, {
    kind: 'live_inference',
    inference_run_id: '0123456789abcdef0123456789abcdef',
    snapshot_id: 'fedcba9876543210fedcba9876543210',
    model: 'BreizhCT SAM Synth CV_0',
    folds: 1,
    device: 'cpu',
    test_time_augmentation: false,
    elapsed_seconds: 1.75,
    artifact_binding_note: '这组 PNG 是本次推理输出的不可变服务端快照。',
  });
  assert.equal(JSON.stringify(payload).includes('GENERIC_RUN_SHOULD_NOT_EXPORT'), false);
  assert.equal(JSON.stringify(payload).includes('PRIVATE_SOURCE_HASH'), false);
  assert.equal(JSON.stringify(payload).includes('D:/private'), false);
});

test('revokes the summary URL and reports failure when the browser click throws', async () => {
  const h = createHarness();
  h.routes.push({
    url: '/api/example',
    respond: () => jsonResponse(result('cached', 'click-failure', {
      evidence_status: 'available',
      evidence: cachedSummaryEvidence(),
    })),
  });
  h.elements.get('example-button').click();
  await completeImages(h);
  h.elements.get('summary-download-anchor').click = () => { throw new Error('blocked by browser'); };
  const revokedBefore = h.revokedBlobUrls.length;
  h.elements.get('download-summary').click();
  const jsonUrl = h.createdBlobUrls.findLast(({ blob }) => blob.type.startsWith('application/json')).value;
  assert.equal(h.revokedBlobUrls.length, revokedBefore + 1);
  assert.ok(h.revokedBlobUrls.includes(jsonUrl));
  assert.match(h.elements.get('summary-download-status').textContent, /浏览器未能启动摘要下载/);
  assert.equal(h.elements.get('summary-download-anchor').href, '');
});
