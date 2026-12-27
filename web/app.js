(() => {
  const $ = (id) => document.getElementById(id);
  const inferButton = $('infer-button');
  const exampleButton = $('example-button');
  const researchButton = $('research-button');
  const researchFile = $('research-file');
  const downloadSummaryButton = $('download-summary');
  const copySummaryButton = $('copy-summary');
  const summaryDownloadAnchor = $('summary-download-anchor');
  const consentIds = ['consent-rights', 'consent-deidentified', 'consent-orientation', 'consent-normalized'];
  let busy = false;
  let requestVersion = 0;
  let statusVersion = 0;
  let statusPending = false;
  let cacheStatusVersion = 0;
  let failedStatusVersion = 0;
  let serviceOnline = false;
  let fileSelectionVersion = 0;
  let zoom = 1;
  let panXRatio = 0;
  let panYRatio = 0;
  let activeDrag = null;
  let currentObjectUrls = [];
  let overlayImage = null;
  let outputBaseHeading = '模型合成结果';
  let outputBaseCaption = '模型合成影像';
  let outputBaseAlt = '';
  const technicalSummaryUrls = new Set();
  let currentTechnicalSummary = null;
  let hasResult = false;
  let displayedResultKind = null;
  let displayedServiceInstance = null;
  let displayedLocalSnapshot = false;
  let history = null;
  let serviceInstance = null;
  let availability = { modelReady: false, exampleReady: false, researchReady: false };

  async function request(path, options) {
    let response;
    try {
      response = await fetch(path, options);
    } catch (_error) {
      throw new Error('无法连接本地服务，请检查服务是否运行，再点击“重新检查”。');
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = body.detail || body.message || `${response.status} ${response.statusText}`;
      const knownErrors = {
        'Inference is busy; retry after the current run finishes.': '推理正在进行，请等待当前任务结束后重试。',
        'Inference adapter is unavailable.': '本地推理组件不可用，请检查服务状态后重试。',
        'Research inference adapter is unavailable.': '研究输入推理组件不可用，请检查服务状态后重试。',
        'Research NPY input exceeds the size limit.': '研究输入文件超过大小限制，请选择更小的 NPY 文件。',
        'Research request body timed out.': '研究输入传输超时，请重新选择文件并重试。',
      };
      if (typeof detail === 'string') {
        const inferenceFailure = detail.match(/^(Research inference|Inference) failed: ([A-Za-z_][A-Za-z0-9_]*)\.$/);
        if (inferenceFailure) {
          throw new Error(`本地推理失败（${inferenceFailure[2]}）；请重新检查服务状态后重试，也可先载入缓存示例。`);
        }
      }
      throw new Error(typeof detail === 'string' && Object.hasOwn(knownErrors, detail)
        ? knownErrors[detail]
        : (typeof detail === 'string' ? detail : JSON.stringify(detail)));
    }
    return body;
  }

  function addSummaryModel(summary, value) {
    if (value === 'BreizhCT SAM Synth CV_0') summary.model = value;
  }

  function normalizedDevice(value) {
    if (value === 'cpu' || value === 'mps') return value;
    if (typeof value === 'string' && /^cuda(?::\d+)?$/i.test(value)) return value.toLowerCase();
    return null;
  }

  function addSummaryDevice(summary, value) {
    const device = normalizedDevice(value);
    if (device) summary.device = device;
  }

  function addSummaryTorchVersion(summary, value) {
    if (typeof value === 'string' && /^[0-9]+(?:\.[0-9]+){1,3}(?:\+[A-Za-z0-9.-]+)?$/.test(value)) {
      summary.torch_version = value;
    }
  }

  function addSummaryFolds(summary, folds) {
    if (Number.isInteger(folds) && folds >= 1 && folds <= 20) summary.folds = folds;
  }

  function addSummarySeconds(summary, key, value) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86400) summary[key] = Number(value.toFixed(3));
  }

  function buildTechnicalSummary(kind, result) {
    const evidence = result.evidence;
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || result.evidence_status === 'unavailable') return null;

    if (kind === 'cached') {
      const knownBinding = 'The historical evidence record does not include hashes binding it to these cached PNGs.';
      if (result.evidence_status !== 'available' || evidence.record_type !== 'historical_cached' || evidence.artifact_binding !== knownBinding) return null;
      const summary = {
        kind: 'historical_cached',
        artifact_binding_note: '历史记录未包含与当前缓存 PNG 绑定的哈希，无法据此核验图与记录的对应关系。',
      };
      addSummaryModel(summary, evidence.model);
      addSummaryFolds(summary, evidence.folds);
      addSummaryDevice(summary, evidence.device);
      addSummaryTorchVersion(summary, evidence.torch_version);
      addSummarySeconds(summary, 'reported_elapsed_seconds', evidence.reported_elapsed_seconds);
      if (typeof evidence.test_time_augmentation === 'boolean') summary.test_time_augmentation = evidence.test_time_augmentation;
      if (evidence.padding === '512x512, bottom/right, normalized value -1') {
        summary.padding_note = '填充到 512×512；右侧和底部补 -1（归一化空间）。';
      }
      if (evidence.limitations === 'Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use.') {
        summary.limitations = '单切片按几何位置选取，未与配对目标验证；DICOM 转换不同于官方数据流程；不可用于临床。';
      }
      const hasTechnicalField = ['model', 'folds', 'device', 'torch_version', 'reported_elapsed_seconds', 'test_time_augmentation']
        .some((key) => Object.hasOwn(summary, key));
      return hasTechnicalField ? summary : null;
    }

    if (kind === 'live') {
      const summary = { kind: 'live_inference' };
      if (typeof evidence.inference_run_id === 'string' && /^[a-f\d]{32}$/i.test(evidence.inference_run_id)) {
        summary.inference_run_id = evidence.inference_run_id.toLowerCase();
      }
      if (typeof evidence.snapshot_id === 'string' && /^[a-f\d]{32}$/i.test(evidence.snapshot_id)) {
        summary.snapshot_id = evidence.snapshot_id.toLowerCase();
      }
      addSummaryModel(summary, evidence.model);
      addSummaryFolds(summary, evidence.folds);
      addSummaryDevice(summary, evidence.device);
      if (typeof evidence.test_time_augmentation === 'boolean') summary.test_time_augmentation = evidence.test_time_augmentation;
      addSummarySeconds(summary, 'elapsed_seconds', result.elapsed_seconds ?? evidence.elapsed_seconds);
      if (evidence.artifact_binding === 'These PNGs are immutable server snapshots copied from this inference run.') {
        summary.artifact_binding_note = '这组 PNG 是本次推理输出的不可变服务端快照。';
      }
      if (evidence.limitations === 'Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use.') {
        summary.limitations = '单切片按几何位置选取，未与配对目标验证；DICOM 转换不同于官方数据流程；不可用于临床。';
      }
      return Object.keys(summary).length > 1 ? summary : null;
    }

    if (kind === 'research') {
      const summary = { kind: 'research' };
      addSummaryModel(summary, evidence.model);
      addSummaryFolds(summary, evidence.folds);
      if (typeof evidence.test_time_augmentation === 'boolean') summary.test_time_augmentation = evidence.test_time_augmentation;
      if (evidence.device === 'cpu') summary.device_type = 'cpu';
      else if (typeof evidence.device === 'string' && /^cuda(?::\d+)?$/i.test(evidence.device)) summary.device_type = 'cuda';
      else if (evidence.device === 'mps') summary.device_type = 'mps';
      addSummarySeconds(summary, 'elapsed_seconds', evidence.elapsed_seconds);
      summary.limitations = '授权、去标识、方向和医学有效性未验证；研究输出仅供研究，非临床用途。';
      const hasTechnicalField = ['model', 'folds', 'device_type', 'elapsed_seconds', 'test_time_augmentation'].some((key) => Object.hasOwn(summary, key));
      return hasTechnicalField ? summary : null;
    }
    return null;
  }

  function setTechnicalSummary(kind, result) {
    currentTechnicalSummary = buildTechnicalSummary(kind, result);
    downloadSummaryButton.disabled = !currentTechnicalSummary;
    copySummaryButton.disabled = !currentTechnicalSummary;
    $('summary-download-status').textContent = currentTechnicalSummary
      ? '摘要对应当前显示的成功结果，可下载或复制。'
      : '当前结果未提供可用技术证据，无法导出摘要。';
  }

  function revokeTechnicalSummaryUrl(url) {
    if (!technicalSummaryUrls.delete(url)) return;
    URL.revokeObjectURL(url);
    if (summaryDownloadAnchor.href === url) summaryDownloadAnchor.removeAttribute('href');
  }

  function revokeAllTechnicalSummaryUrls() {
    for (const url of [...technicalSummaryUrls]) revokeTechnicalSummaryUrl(url);
  }

  function downloadTechnicalSummary() {
    if (!currentTechnicalSummary) {
      $('summary-download-status').textContent = '当前结果没有可用技术证据，未生成摘要。';
      return;
    }
    let url = null;
    try {
      const blob = new Blob([JSON.stringify(currentTechnicalSummary, null, 2)], { type: 'application/json;charset=utf-8' });
      url = URL.createObjectURL(blob);
      technicalSummaryUrls.add(url);
      summaryDownloadAnchor.href = url;
      summaryDownloadAnchor.download = `openl-${currentTechnicalSummary.kind}-technical-summary.json`;
      summaryDownloadAnchor.click();
      setTimeout(() => revokeTechnicalSummaryUrl(url), 1000);
      $('summary-download-status').textContent = busy
        ? '已请求下载当前显示结果的摘要；新请求仍在处理。'
        : '已请求本机浏览器下载 JSON 技术摘要。';
    } catch (_error) {
      if (url) revokeTechnicalSummaryUrl(url);
      $('summary-download-status').textContent = '浏览器未能启动摘要下载，请重试。';
    }
  }

  async function copyTechnicalSummary() {
    const summary = currentTechnicalSummary;
    if (!summary) return;
    try {
      if (!window.navigator?.clipboard?.writeText) throw new Error('剪贴板不可用');
      await window.navigator.clipboard.writeText(JSON.stringify(summary, null, 2));
      if (summary === currentTechnicalSummary) $('summary-download-status').textContent = '已复制当前结果的 JSON 技术摘要。';
    } catch (_error) {
      if (summary === currentTechnicalSummary) $('summary-download-status').textContent = '复制失败，请使用下载技术摘要。';
    }
  }

  function setAvailability(status) {
    serviceOnline = true;
    serviceInstance = typeof status.service_instance === 'string' ? status.service_instance : null;
    $('local-tag').classList.remove('checking', 'offline');
    $('local-tag-label').textContent = '本机服务在线';
    const modelReady = Boolean(status.model_ready);
    const exampleReady = Boolean(status.example_ready);
    const researchReady = Boolean(status.research_ready ?? modelReady);
    const modelLoaded = status.model_loaded === true;
    availability = { modelReady, exampleReady, researchReady };
    const serviceReady = modelReady || exampleReady || researchReady;
    researchFile.disabled = busy;
    consentIds.forEach((id) => { $(id).disabled = busy; });
    inferButton.disabled = busy || !modelReady;
    exampleButton.disabled = busy || !exampleReady;
    updateResearchAvailability();
    $('model-state').textContent = (modelReady || researchReady) && modelLoaded ? '模型已加载' : (modelReady ? '文件与依赖已检查' : (researchReady ? '研究依赖已检查' : '未就绪'));
    $('device-state').textContent = status.device || '未知';
    $('model-message').textContent = modelLoaded ? '' : (status.message || '首次推理时加载模型。');
    $('model-badge').textContent = (modelReady || researchReady) ? '可用' : (exampleReady ? '仅缓存可用' : '不可用');
    $('system-message').textContent = modelReady ? '可以运行推理或载入示例。' : (researchReady ? '研究推理可用。' : (exampleReady ? '可载入缓存示例。' : (status.message || '本地服务未就绪。')));
    $('system-state').classList.toggle('ready', serviceReady);
    $('system-state').classList.toggle('error', !serviceReady);
    updateImageDownloadAvailability();
  }

  function updateImageDownloadAvailability() {
    const serverBacked = hasResult && displayedResultKind !== 'research' && !displayedLocalSnapshot;
    const restarted = serverBacked && serviceOnline && displayedServiceInstance && serviceInstance && displayedServiceInstance !== serviceInstance;
    const unavailable = serverBacked && (!serviceOnline || restarted);
    if (serverBacked) {
      $('download-input').hidden = Boolean(unavailable);
      $('download-output').hidden = Boolean(unavailable);
    }
    const note = $('download-availability-note');
    note.hidden = !unavailable;
    note.textContent = restarted
      ? '本机服务已重启，当前图像下载链接已失效；可重新载入示例或运行推理。页面仍显示之前的结果。'
      : '本机服务暂不可用，当前图像下载链接暂不可用；恢复后可重新检查。';
  }

  function showModelStatusFailure() {
    $('system-message').textContent = availability.exampleReady
      ? '缓存示例可用；模型状态检查失败，可点击“重新检查”重试。'
      : '本机服务已响应，但缓存不可用且模型状态检查失败。';
    $('model-badge').textContent = '模型状态检查失败';
    $('model-state').textContent = '无法检查';
    $('device-state').textContent = '无法检查';
    $('model-message').textContent = '未能确认模型与设备状态；可重新检查。';
    $('system-state').classList.toggle('ready', availability.exampleReady);
    $('system-state').classList.add('error');
  }

  async function refreshStatus(manual = false) {
    const checkCacheEarly = !serviceOnline || (!availability.modelReady && !availability.researchReady);
    const version = ++statusVersion;
    statusPending = true;
    updateResearchAvailability();
    if (serviceOnline) {
      $('system-message').textContent = '正在重新检查本机服务；其余状态暂为上次检查结果。';
    } else if (version > 1) {
      $('system-message').textContent = '正在重新连接本机服务；等待检查结果。';
    }
    const slowNotice = setTimeout(() => {
      if (version !== statusVersion || !statusPending) return;
      $('system-message').textContent = '状态检查耗时较长，仍在等待本机服务；可点击“重新检查”重试。';
      $('model-message').textContent = '模型与设备状态尚未返回；这不代表服务已离线。';
    }, 15000);
    if (checkCacheEarly) checkInitialExample(version);
    try {
      const status = await request('/api/status');
      if (version === statusVersion) {
        statusPending = false;
        setAvailability(status);
        if (manual) $('system-message').textContent = `检查完成：${$('system-message').textContent}`;
      }
    } catch (_error) {
      if (version !== statusVersion) return;
      statusPending = false;
      failedStatusVersion = version;
      if (cacheStatusVersion === version) {
        showModelStatusFailure();
        return;
      }
      serviceOnline = false;
      updateImageDownloadAvailability();
      $('local-tag').classList.remove('checking');
      $('local-tag').classList.add('offline');
      $('local-tag-label').textContent = '本机服务离线';
      availability = { modelReady: false, exampleReady: false, researchReady: false };
      $('system-message').textContent = '无法检查本机服务，请运行 start-local.cmd 后点击“重新检查”。';
      $('system-state').classList.remove('ready');
      $('system-state').classList.add('error');
      $('model-badge').textContent = '服务离线';
      $('model-state').textContent = '不可用';
      $('device-state').textContent = '不可用';
      $('model-message').textContent = '服务未响应，无法检查模型与设备。';
      inferButton.disabled = true;
      exampleButton.disabled = true;
      researchFile.disabled = true;
      consentIds.forEach((id) => { $(id).disabled = true; });
      updateResearchAvailability();
      // A warm model-status check does not start a parallel cache probe. If it
      // fails, probe now so a working cached example is not left unavailable.
      if (!checkCacheEarly) checkInitialExample(version);
    } finally {
      clearTimeout(slowNotice);
    }
  }

  async function checkInitialExample(version) {
    try {
      const status = await request('/api/example-status');
      if (version !== statusVersion || (!statusPending && failedStatusVersion !== version)) return;
      cacheStatusVersion = version;
      serviceOnline = true;
      serviceInstance = typeof status.service_instance === 'string' ? status.service_instance : null;
      updateImageDownloadAvailability();
      availability = { modelReady: false, exampleReady: Boolean(status.example_ready), researchReady: false };
      $('local-tag').classList.remove('checking', 'offline');
      $('local-tag-label').textContent = '本机服务在线';
      exampleButton.disabled = busy || !availability.exampleReady;
      inferButton.disabled = true;
      researchFile.disabled = true;
      consentIds.forEach((id) => { $(id).disabled = true; });
      updateResearchAvailability();
      if (failedStatusVersion === version) {
        showModelStatusFailure();
        return;
      }
      $('model-badge').textContent = '推理依赖检查中';
      $('model-state').textContent = '正在检查';
      $('device-state').textContent = '正在检查';
      $('model-message').textContent = '正在检查推理依赖与设备，首次检查可能需要一些时间。';
      $('system-message').textContent = availability.exampleReady
        ? '缓存示例可用；推理依赖与设备仍在检查。'
        : '正在检查推理依赖与设备；缓存示例不可用。';
      $('system-state').classList.toggle('ready', availability.exampleReady);
      $('system-state').classList.remove('error');
    } catch (_error) {
      // The full status check reports service errors.
    }
  }

  function imageUrl(value) {
    if (typeof value !== 'string' || !value.trim()) throw new Error('服务响应缺少影像地址。');
    return new URL(value, window.location.href).href;
  }

  function loadImage(url, alt) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.alt = alt;
      img.onload = async () => {
        try {
          if (typeof img.decode === 'function') await img.decode();
          if (!img.naturalWidth || !img.naturalHeight) throw new Error('图像尺寸无效');
          resolve(img);
        } catch (_error) {
          reject(new Error('影像解码失败。'));
        }
      };
      img.onerror = () => reject(new Error('影像加载失败，请检查本地服务或重试。'));
      img.src = url;
    });
  }

  function viewports() {
    return [$('input-viewport'), $('output-viewport')];
  }

  function applyDisplayAdjustments() {
    const brightness = Number($('display-brightness').value);
    const contrast = Number($('display-contrast').value);
    $('brightness-value').textContent = `${brightness}%`;
    $('contrast-value').textContent = `${contrast}%`;
    viewports().forEach((viewport) => {
      viewport.style.filter = `brightness(${brightness}%) contrast(${contrast}%)`;
    });
  }

  function resetDisplayAdjustments(enabled) {
    $('display-brightness').value = '100';
    $('display-contrast').value = '100';
    $('display-brightness').disabled = !enabled;
    $('display-contrast').disabled = !enabled;
    $('display-reset').disabled = !enabled;
    applyDisplayAdjustments();
  }

  function movementBounds(viewport) {
    const img = viewport.querySelector('img');
    if (!img || !img.naturalWidth || !img.naturalHeight || !viewport.clientWidth || !viewport.clientHeight) {
      return { x: 0, y: 0 };
    }
    const fit = Math.min(viewport.clientWidth / img.naturalWidth, viewport.clientHeight / img.naturalHeight);
    return {
      x: Math.max(0, (img.naturalWidth * fit * zoom - viewport.clientWidth) / 2),
      y: Math.max(0, (img.naturalHeight * fit * zoom - viewport.clientHeight) / 2),
    };
  }

  function sharedBounds() {
    return viewports().reduce((shared, viewport) => {
      const bounds = movementBounds(viewport);
      return { x: Math.max(shared.x, bounds.x), y: Math.max(shared.y, bounds.y) };
    }, { x: 0, y: 0 });
  }

  function renderView() {
    const shared = sharedBounds();
    if (!shared.x) panXRatio = 0;
    if (!shared.y) panYRatio = 0;
    viewports().forEach((viewport) => {
      const img = viewport.querySelector('img');
      const bounds = movementBounds(viewport);
      const pannable = Boolean(img && img.naturalWidth && (bounds.x > 0 || bounds.y > 0));
      viewport.classList.toggle('pannable', pannable);
      if (img) {
        img.draggable = false;
        img.style.transform = `translate(${panXRatio * bounds.x}px, ${panYRatio * bounds.y}px) scale(${zoom})`;
        if (viewport.id === 'output-viewport' && overlayImage) overlayImage.style.transform = img.style.transform;
      }
    });
    $('zoom-level').textContent = `${Math.round(zoom * 100)}%`;
    $('pan-position').textContent = !shared.x && !shared.y ? '居中' : `横 ${Math.round(panXRatio * 100)}% · 纵 ${Math.round(panYRatio * 100)}%`;
    window.OpenLComparison?.updateView();
  }

  function setPan(x, y) {
    const bounds = sharedBounds();
    panXRatio = bounds.x ? Math.max(-1, Math.min(1, x)) : 0;
    panYRatio = bounds.y ? Math.max(-1, Math.min(1, y)) : 0;
    renderView();
  }

  function setZoom(next) {
    zoom = Math.max(0.5, Math.min(4, next));
    renderView();
  }

  function stopDrag() {
    if (!activeDrag) return;
    const { viewport, pointerId } = activeDrag;
    activeDrag = null;
    viewport.classList.remove('is-dragging');
    if (viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId);
  }

  function resetView() {
    stopDrag();
    zoom = 1;
    panXRatio = 0;
    panYRatio = 0;
    renderView();
  }

  function installPanControls(viewport) {
    viewport.addEventListener('pointerdown', (event) => {
      const img = viewport.querySelector('img');
      const bounds = movementBounds(viewport);
      if (activeDrag || !img || !img.naturalWidth || (!bounds.x && !bounds.y) || (event.pointerType === 'mouse' && event.button !== 0)) return;
      event.preventDefault();
      viewport.setPointerCapture(event.pointerId);
      activeDrag = { viewport, pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY,
        boundX: bounds.x, boundY: bounds.y };
      viewport.classList.add('is-dragging');
    });
    viewport.addEventListener('pointermove', (event) => {
      if (!activeDrag || activeDrag.viewport !== viewport || activeDrag.pointerId !== event.pointerId) return;
      const drag = activeDrag;
      const dx = drag.boundX ? (event.clientX - drag.lastX) / drag.boundX : 0;
      const dy = drag.boundY ? (event.clientY - drag.lastY) / drag.boundY : 0;
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      setPan(panXRatio + dx, panYRatio + dy);
    });
    viewport.addEventListener('pointerup', (event) => {
      if (activeDrag && activeDrag.viewport === viewport && activeDrag.pointerId === event.pointerId) stopDrag();
    });
    viewport.addEventListener('pointercancel', (event) => {
      if (activeDrag && activeDrag.viewport === viewport && activeDrag.pointerId === event.pointerId) stopDrag();
    });
    viewport.addEventListener('lostpointercapture', (event) => {
      if (activeDrag && activeDrag.viewport === viewport && activeDrag.pointerId === event.pointerId) {
        activeDrag = null;
        viewport.classList.remove('is-dragging');
      }
    });
    viewport.addEventListener('keydown', (event) => {
      const step = 0.1;
      let nextX = panXRatio;
      let nextY = panYRatio;
      const bounds = sharedBounds();
      if (event.key === 'ArrowLeft') nextX += step;
      else if (event.key === 'ArrowRight') nextX -= step;
      else if (event.key === 'ArrowUp') nextY += step;
      else if (event.key === 'ArrowDown') nextY -= step;
      else return;
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !bounds.x) return;
      if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !bounds.y) return;
      event.preventDefault();
      setPan(nextX, nextY);
    });
  }

  function setEvidence(evidence, evidenceStatus, kind) {
    const box = $('result-evidence');
    const summary = $('evidence-summary');
    const raw = $('evidence-raw');
    const statusNote = $('evidence-status-note');
    const title = $('evidence-title');
    summary.replaceChildren();
    raw.textContent = '';
    statusNote.hidden = false;
    title.textContent = kind === 'cached' ? '缓存历史技术详情' : '技术详情';
    const hasRecord = evidence && typeof evidence === 'object' && !Array.isArray(evidence) && Object.keys(evidence).length > 0;
    const unavailable = !hasRecord || evidenceStatus === 'unavailable';
    statusNote.classList.toggle('evidence-unavailable', unavailable);
    if (unavailable) {
      box.hidden = true;
      statusNote.textContent = kind === 'cached'
        ? '缓存影像仍可显示；服务未提供可用的历史证据记录，也没有本次新推理记录。'
        : `影像仍可显示；${kind === 'live' ? '本次推理' : '本次自选请求'}未返回可用的技术证据记录。`;
      return;
    }
    const cacheBinding = 'The historical evidence record does not include hashes binding it to these cached PNGs.';
    const liveBinding = 'These PNGs are immutable server snapshots copied from this inference run.';
    const cachedLimitations = 'Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use.';
    const researchLimitations = 'Caller-provided normalized array; authorization, de-identification, orientation, and medical validity are unverified. Research output is not for clinical use.';
    const paddingText = '512x512, bottom/right, normalized value -1';
    const localizedValue = (key, value) => {
      if (key === 'test_time_augmentation' && typeof value === 'boolean') return value ? '已启用' : '未启用';
      if (key === 'artifact_binding' && value === cacheBinding) return '历史记录未包含与当前缓存 PNG 绑定的哈希，无法据此核验图与记录的对应关系。';
      if (key === 'artifact_binding' && value === liveBinding) return '这组 PNG 是本次推理输出的不可变服务端快照。';
      if (key === 'padding' && value === paddingText) return '填充到 512×512；右侧和底部补 -1（归一化空间）。';
      if (key === 'limitations' && value === cachedLimitations) return '单切片按几何位置选取，未与配对目标验证；DICOM 转换不同于官方数据流程；不可用于临床。';
      if (key === 'limitations' && value === researchLimitations) return '输入数组由调用方提供；授权、去标识、方向和医学有效性未验证；研究输出不可用于临床。';
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    };
    const labels = {
      device: '设备', elapsed_seconds: kind === 'cached' ? '历史报告耗时（秒）' : '本次报告耗时（秒）',
      reported_elapsed_seconds: '历史报告耗时（秒）', model: '模型', folds: '折数',
      input_shape: '输入尺寸', inference_run_id: '推理运行 ID', run_id: '兼容推理运行 ID', snapshot_id: '服务端快照 ID',
      source_sha256: '来源 SHA-256', model_sha256: '模型 SHA-256',
      test_time_augmentation: '测试时增强', torch_version: 'PyTorch 版本',
      input_contract: '输入契约', padding: '填充方式', limitations: '限制', artifact_binding: '图像关联说明',
    };
    const available = Object.entries(evidence).filter(([key, value]) => labels[key] && value !== null && value !== undefined && value !== '');
    available.filter(([key]) => labels[key]).forEach(([key, value]) => {
      const item = document.createElement('span');
      item.textContent = `${labels[key]}：${localizedValue(key, value)}`;
      summary.append(item);
    });
    raw.textContent = JSON.stringify(evidence, null, 2);
    box.hidden = false;
    if (kind === 'cached') {
      const binding = typeof evidence.artifact_binding === 'string'
        ? localizedValue('artifact_binding', evidence.artifact_binding)
        : '历史记录没有提供图像绑定字段。';
      const historicalTime = Number.isFinite(evidence.reported_elapsed_seconds)
        ? `记录中的 ${evidence.reported_elapsed_seconds.toFixed(2)} 秒是历史耗时，不是本次推理耗时。 ` : '';
      statusNote.textContent = `缓存示例与历史记录分别保存；载入示例不是新推理。${historicalTime}${binding}`;
    } else if (kind === 'live') {
      statusNote.textContent = typeof evidence.artifact_binding === 'string'
        ? localizedValue('artifact_binding', evidence.artifact_binding)
        : '本次推理证据没有提供图像绑定字段。';
    } else {
      statusNote.textContent = '以下技术详情来自本次自选研究请求的响应。';
    }
  }

  function commitResult({ inputUrl, outputUrl, version, kind, inputLabel, outputLabel, subtitle, result, fromHistory = false }) {
    if (version !== requestVersion) return false;
    const live = kind === 'live';
    const badge = $('result-type');
    badge.hidden = false;
    badge.className = `result-type ${kind === 'research' ? 'research' : (live ? 'live' : 'cached')}`;
    badge.textContent = kind === 'research' ? '自选研究输入' : (live ? '本次模型推理' : '缓存示例（非本次推理）');
    $('result-subtitle').textContent = subtitle;
    $('input-viewport').replaceChildren(result.inputImage);
    $('output-viewport').replaceChildren(result.outputImage);
    outputBaseAlt = result.outputImage.alt;
    const matchingDimensions = result.inputImage.naturalWidth === result.outputImage.naturalWidth &&
      result.inputImage.naturalHeight === result.outputImage.naturalHeight;
    overlayImage = null;
    $('overlay-amount').value = '0';
    $('overlay-value').textContent = '0%';
    $('overlay-amount').disabled = !matchingDimensions;
    $('overlay-note').textContent = matchingDimensions ? '0% 为合成图，100% 为输入图。' : '两张影像尺寸不同，无法叠加；仍可并排查看。';
    if (matchingDimensions) {
      overlayImage = result.inputImage.cloneNode();
      overlayImage.className = 'comparison-overlay';
      overlayImage.setAttribute('aria-hidden', 'true');
      overlayImage.style.opacity = '0';
      overlayImage.draggable = false;
      $('output-viewport').append(overlayImage);
    }
    $('input-viewport').classList.remove('empty-viewport');
    $('output-viewport').classList.remove('empty-viewport');
    $('input-caption').textContent = inputLabel;
    outputBaseCaption = outputLabel;
    $('output-caption').textContent = outputBaseCaption;
    $('input-heading').textContent = kind === 'research' ? '自选研究输入' : (kind === 'cached' ? '公开样本 · 缓存示例输入' : '公开样本 · 本次推理输入');
    outputBaseHeading = kind === 'research' ? '自选研究 · 模型合成' : (kind === 'cached' ? '缓存模型合成结果' : '本次模型合成结果');
    $('output-heading').textContent = outputBaseHeading;
    $('download-input').href = inputUrl;
    $('download-output').href = outputUrl;
    $('download-input').download = kind === 'research' ? 'openl-research-input.png' : (kind === 'cached' ? 'openl-cached-input.png' : 'openl-live-input.png');
    $('download-output').download = kind === 'research' ? 'openl-research-output.png' : (kind === 'cached' ? 'openl-cached-output.png' : 'openl-live-output.png');
    $('download-input').hidden = false;
    $('download-output').hidden = false;
    $('result-message').textContent = kind === 'research' ? '自选研究推理完成。' : (live ? '本地推理完成。' : '已载入缓存示例。');
    const elapsed = kind === 'cached' ? undefined : (Number.isFinite(result.elapsed_seconds) ? result.elapsed_seconds : result.evidence?.elapsed_seconds);
    $('elapsed').textContent = Number.isFinite(elapsed) ? `显示结果的服务报告耗时 ${elapsed.toFixed(2)} 秒` : '';
    setEvidence(result.evidence, result.evidence_status, kind);
    revokeAllTechnicalSummaryUrls();
    setTechnicalSummary(kind, result);
    $('error-box').hidden = true;
    hasResult = true;
    displayedResultKind = kind;
    displayedServiceInstance = kind === 'research' ? null : (typeof result.service_instance === 'string' ? result.service_instance : null);
    displayedLocalSnapshot = fromHistory;
    updateImageDownloadAvailability();
    resetDisplayAdjustments(true);
    resetView();
    if (kind !== 'research') {
      currentObjectUrls.forEach((url) => URL.revokeObjectURL(url));
      currentObjectUrls = [];
    }
    if (!fromHistory && history) {
      const { inputImage, outputImage, input_png_base64, output_png_base64, ...metadata } = result;
      const label = kind === 'research' ? '自选研究输入' : (result.sample_label || '公开样本');
      history.add({ inputUrl, outputUrl, kind, label, inputLabel, outputLabel, subtitle, result: metadata });
    }
    return true;
  }

  async function restoreHistory(entry) {
    if (busy) return;
    const version = ++requestVersion;
    const urls = [URL.createObjectURL(entry.inputBlob), URL.createObjectURL(entry.outputBlob)];
    setBusy(true, null);
    $('result-message').textContent = '正在载入会话记录…';
    try {
      const [inputImage, outputImage] = await Promise.all([
        loadImage(urls[0], entry.kind === 'research' ? '自选研究输入' : '公开增强前 MRI 样本'),
        loadImage(urls[1], '模型合成影像结果'),
      ]);
      const committed = commitResult({ inputUrl: urls[0], outputUrl: urls[1], version,
        kind: entry.kind, inputLabel: entry.inputLabel, outputLabel: entry.outputLabel,
        subtitle: entry.subtitle, fromHistory: true, result: { ...entry.result, inputImage, outputImage } });
      if (!committed) return;
      currentObjectUrls.forEach((url) => URL.revokeObjectURL(url));
      currentObjectUrls = urls.splice(0);
    } catch (error) {
      if (version === requestVersion) showError(`会话记录载入失败：${error.message}`);
    } finally {
      urls.forEach((url) => URL.revokeObjectURL(url));
      if (version === requestVersion) setBusy(false, null);
    }
  }

  async function displayResult(result, expectedKind, version) {
    if (result.kind !== expectedKind) throw new Error(`响应类型不匹配（预期 ${expectedKind}，收到 ${String(result.kind)}）。`);
    const inputUrl = imageUrl(result.input_url);
    const outputUrl = imageUrl(result.output_url);
    const [inputImage, outputImage] = await Promise.all([
      loadImage(inputUrl, '公开增强前 MRI 样本'),
      loadImage(outputUrl, '模型合成影像结果'),
    ]);
    const live = expectedKind === 'live';
    commitResult({ inputUrl, outputUrl, version, kind: expectedKind,
      inputLabel: '公开 I-SPY 2 增强前样本',
      outputLabel: live ? '当前模型生成的合成结果' : '已保存的模型合成结果',
      subtitle: '',
      result: { ...result, inputImage, outputImage } });
  }

  function updateResearchAvailability() {
    const hasFile = Boolean(researchFile.files && researchFile.files.length === 1);
    const remaining = consentIds.filter((id) => !$(id).checked).length;
    const consented = remaining === 0;
    researchButton.disabled = busy || !availability.researchReady || !hasFile || !consented;
    const requirements = [];
    if (!availability.researchReady) {
      requirements.push(statusPending ? '正在检查研究推理环境' : '研究推理环境尚不可用，请重新检查');
    }
    if (!hasFile) requirements.push('选择一个 NPY 文件');
    if (remaining) requirements.push(`确认剩余 ${remaining} 项声明`);
    $('research-readiness').textContent = busy
      ? '本机任务进行中，请等待完成。'
      : requirements.length
        ? `运行前需要：${requirements.join('；')}。`
        : '已满足运行条件；文件内容将在运行前检查。';
  }

  function validateNpy(buffer, filename) {
    const bytes = new Uint8Array(buffer);
    if (!/\.npy$/i.test(filename)) throw new Error('请选择扩展名为 .npy 的文件。');
    if (bytes.length < 12 || bytes.length > 10 * 1024 + 512 * 512 * 4 + 12) throw new Error('文件大小无效；二维输入最多为 512 × 512 个 float32。');
    const magic = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];
    if (!magic.every((byte, index) => bytes[index] === byte)) throw new Error('文件不是有效的 NumPy .npy 文件。');
    const major = bytes[6];
    if (bytes[7] !== 0) throw new Error('仅支持 NPY 版本 1.0、2.0 或 3.0。');
    let headerStart;
    let headerLength;
    if (major === 1) {
      headerStart = 10;
      headerLength = bytes[8] | (bytes[9] << 8);
    } else if (major === 2 || major === 3) {
      if (bytes.length < 12) throw new Error('NPY 文件头不完整。');
      headerStart = 12;
      headerLength = bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24);
    } else {
      throw new Error('仅支持 NPY 版本 1.0、2.0 或 3.0。');
    }
    const dataStart = headerStart + headerLength;
    if (headerLength < 1 || dataStart > bytes.length || headerLength > 10 * 1024) throw new Error('NPY 文件头长度无效。');
    const header = new TextDecoder(major === 3 ? 'utf-8' : 'ascii').decode(bytes.subarray(headerStart, dataStart));
    if (!/['"]descr['"]\s*:\s*['"]<f4['"]/.test(header)) throw new Error('数据类型必须是 little-endian float32（<f4）。');
    if (!/['"]fortran_order['"]\s*:\s*False\b/.test(header)) throw new Error('数组必须是 C 连续顺序（fortran_order 为 False）。');
    const shapeMatch = header.match(/['"]shape['"]\s*:\s*\(\s*(\d+)\s*,\s*(\d+)\s*,?\s*\)/);
    if (!shapeMatch) throw new Error('仅支持二维数组；每个维度须在 1 到 512 之间。');
    const rows = Number(shapeMatch[1]);
    const columns = Number(shapeMatch[2]);
    if (rows < 1 || rows > 512 || columns < 1 || columns > 512) throw new Error('数组每个维度须在 1 到 512 之间。');
    if (dataStart + rows * columns * 4 !== bytes.length) throw new Error('NPY 数据长度与数组形状不匹配。');
    const view = new DataView(buffer, dataStart);
    const firstValue = view.getFloat32(0, true);
    let hasVariation = false;
    for (let offset = 0; offset < rows * columns * 4; offset += 4) {
      const value = view.getFloat32(offset, true);
      if (!Number.isFinite(value)) throw new Error('数组包含 NaN 或无穷值，请修正后再试。');
      if (value !== firstValue) hasVariation = true;
    }
    if (!hasVariation) throw new Error('数组所有数值相同，无法生成有效的显示范围。');
    return { rows, columns };
  }

  function base64PngUrl(value) {
    if (typeof value !== 'string' || !value) throw new Error('服务响应缺少 PNG 影像数据。');
    let decoded;
    try { decoded = atob(value); } catch (_error) { throw new Error('服务返回的 PNG 编码无效。'); }
    const bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
    if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
      throw new Error('服务返回的数据不是有效 PNG。');
    }
    return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  }

  async function runResearch() {
    if (busy || researchButton.disabled) return;
    const file = researchFile.files[0];
    const version = ++requestVersion;
    const selectedVersion = fileSelectionVersion;
    clearResearchError();
    setBusy(true, researchButton);
    $('error-box').hidden = true;
    $('result-message').textContent = `正在读取并检查研究数组…${hasResult ? ' 当前影像仍为上一次成功结果。' : ''}`;
    let newUrls = [];
    try {
      const maxNpyBytes = 10 * 1024 + 512 * 512 * 4 + 12;
      if (file.size < 12 || file.size > maxNpyBytes) {
        throw new Error(`文件大小无效，须不超过 ${maxNpyBytes.toLocaleString()} 字节。`);
      }
      const buffer = await file.arrayBuffer();
      if (version !== requestVersion || selectedVersion !== fileSelectionVersion ||
          researchFile.files[0] !== file || !consentIds.every((id) => $(id).checked)) {
        throw new Error('文件或确认状态已变化，请重新选择文件并确认后再运行。');
      }
      const shape = validateNpy(buffer, file.name);
      $('result-message').textContent = `正在将研究数组发送到本机服务并等待两张 PNG…${hasResult ? ' 当前影像仍为上一次成功结果。' : ''}`;
      const result = await request('/api/research/infer', {
        method: 'POST',
        headers: {
          'X-OpenL-Request': '1',
          'X-OpenL-Input': 'normalized-f32-v1',
          'Content-Type': 'application/octet-stream',
        },
        body: buffer,
      });
      if (version !== requestVersion || selectedVersion !== fileSelectionVersion) return;
      if (result.kind !== 'research') throw new Error(`响应类型不匹配（预期 research，收到 ${String(result.kind)}）。`);
      const inputUrl = base64PngUrl(result.input_png_base64);
      newUrls.push(inputUrl);
      const outputUrl = base64PngUrl(result.output_png_base64);
      newUrls.push(outputUrl);
      const [inputImage, outputImage] = await Promise.all([
        loadImage(inputUrl, '用户声明的已预处理研究输入'),
        loadImage(outputUrl, '模型合成的研究输出影像'),
      ]);
      if (selectedVersion !== fileSelectionVersion) return;
      const committed = commitResult({ inputUrl, outputUrl, version, kind: 'research',
        inputLabel: `自选研究数组 · ${shape.rows} × ${shape.columns} · 用户声明预处理`,
        outputLabel: '模型合成结果 · 非真实增强扫描',
        subtitle: ' 自选输入的预处理声明由用户提供，程序无法验证。',
        result: { ...result, inputImage, outputImage } });
      if (committed) {
        currentObjectUrls.forEach((url) => URL.revokeObjectURL(url));
        currentObjectUrls = newUrls;
        newUrls = [];
      }
    } catch (error) {
      if (version === requestVersion && selectedVersion === fileSelectionVersion) {
        $('research-error').textContent = `研究推理失败：${error.message}`;
        $('research-error').hidden = false;
        showError(error.message);
      }
    } finally {
      newUrls.forEach((url) => URL.revokeObjectURL(url));
      if (version === requestVersion) {
        setBusy(false, researchButton);
        refreshStatus();
      }
    }
  }

  function clearResult() {
    const wasBusy = busy;
    requestVersion += 1;
    clearResearchError();
    overlayImage = null;
    $('overlay-amount').value = '0';
    $('overlay-amount').disabled = true;
    $('overlay-value').textContent = '0%';
    $('overlay-note').textContent = '载入影像后可调整叠加比例。';
    $('input-viewport').replaceChildren(Object.assign(document.createElement('p'), { textContent: '等待影像' }));
    $('output-viewport').replaceChildren(Object.assign(document.createElement('p'), { textContent: '等待结果' }));
    $('input-viewport').classList.add('empty-viewport');
    $('output-viewport').classList.add('empty-viewport');
    $('input-caption').textContent = 'TCIA I-SPY 2 · 增强前 MRI';
    outputBaseCaption = '模型合成影像';
    $('output-caption').textContent = outputBaseCaption;
    $('input-heading').textContent = '公开样本 · 增强前';
    outputBaseHeading = '模型合成结果';
    $('output-heading').textContent = outputBaseHeading;
    $('result-subtitle').textContent = '';
    $('result-type').hidden = true;
    $('download-input').hidden = true;
    $('download-output').hidden = true;
    $('evidence-summary').replaceChildren();
    $('evidence-raw').textContent = '';
    $('result-evidence').hidden = true;
    $('evidence-status-note').hidden = true;
    $('elapsed').textContent = '';
    $('result-message').textContent = wasBusy
      ? '已清除页面结果。运行中的任务可能继续，结果不会显示；已下载文件仍保留。'
      : '已清除页面结果，已下载文件仍保留。';
    hasResult = false;
    displayedResultKind = null;
    displayedServiceInstance = null;
    displayedLocalSnapshot = false;
    if (history) history.deselect();
    $('download-availability-note').hidden = true;
    currentTechnicalSummary = null;
    downloadSummaryButton.disabled = true;
    copySummaryButton.disabled = true;
    $('summary-download-status').textContent = '';
    revokeAllTechnicalSummaryUrls();
    $('error-box').hidden = true;
    currentObjectUrls.forEach((url) => URL.revokeObjectURL(url));
    currentObjectUrls = [];
    fileSelectionVersion += 1;
    researchFile.value = '';
    $('research-file-status').textContent = '尚未选择文件。';
    consentIds.forEach((id) => { $(id).checked = false; });
    busy = false;
    setBusy(false, researchButton);
    updateResearchAvailability();
    resetDisplayAdjustments(false);
    resetView();
  }

  function showError(message) {
    $('error-box').textContent = hasResult
      ? `操作失败：${message} 图像${currentTechnicalSummary ? '和摘要' : ''}仍对应上次结果。`
      : `操作失败：${message}`;
    $('error-box').hidden = false;
    $('result-message').textContent = '';
    $('summary-download-status').textContent = '';
  }

  function clearResearchError() {
    $('research-error').hidden = true;
    $('research-error').textContent = '';
  }

  function setBusy(next, button) {
    busy = next;
    if (next && currentTechnicalSummary) {
      $('summary-download-status').textContent = '新请求处理中；摘要仍对应当前显示的上一次成功结果。';
    }
    for (const action of [inferButton, exampleButton, researchButton]) {
      const active = next && action === button;
      action.classList.toggle('busy', active);
      action.setAttribute('aria-busy', String(active));
    }
    inferButton.disabled = next || !availability.modelReady;
    exampleButton.disabled = next || !availability.exampleReady;
    researchFile.disabled = next || !serviceOnline;
    consentIds.forEach((id) => { $(id).disabled = next || !serviceOnline; });
    updateResearchAvailability();
  }

  async function run(button, endpoint, kind) {
    if (busy) return;
    const version = ++requestVersion;
    setBusy(true, button);
    $('error-box').hidden = true;
    const waitingMessage = kind === 'live' ? '正在等待本地模型和两张影像…' : '正在读取缓存并检查两张影像…';
    $('result-message').textContent = `${waitingMessage}${hasResult ? ' 当前影像仍为上一次成功结果。' : ''}`;
    try {
      const options = kind === 'live' ? { method: 'POST', headers: { 'X-OpenL-Request': '1' } } : undefined;
      const result = await request(endpoint, options);
      if (version !== requestVersion) return;
      await displayResult(result, kind, version);
    } catch (error) {
      if (version === requestVersion) showError(error.message);
    } finally {
      if (version === requestVersion) {
        setBusy(false, button);
        refreshStatus();
      }
    }
  }

  inferButton.addEventListener('click', () => {
    const sample = window.OpenLSamples?.selectedId();
    run(inferButton, sample ? `/api/infer?sample=${encodeURIComponent(sample)}` : '/api/infer', 'live');
  });
  exampleButton.addEventListener('click', () => run(exampleButton, '/api/example', 'cached'));
  researchFile.addEventListener('change', () => {
    fileSelectionVersion += 1;
    clearResearchError();
    consentIds.forEach((id) => { $(id).checked = false; });
    const file = researchFile.files && researchFile.files[0];
    $('research-file-status').textContent = file ? `已选择：${file.name}（${file.size.toLocaleString()} 字节）；全部确认已重置。` : '尚未选择文件。';
    updateResearchAvailability();
  });
  consentIds.forEach((id) => $(id).addEventListener('change', updateResearchAvailability));
  researchButton.addEventListener('click', runResearch);
  $('clear-result').addEventListener('click', clearResult);
  downloadSummaryButton.addEventListener('click', downloadTechnicalSummary);
  copySummaryButton.addEventListener('click', copyTechnicalSummary);
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) {
      if (history) history.clear();
      currentObjectUrls.forEach((url) => URL.revokeObjectURL(url));
      currentObjectUrls = [];
      revokeAllTechnicalSummaryUrls();
    }
  });
  $('zoom-in').addEventListener('click', () => setZoom(zoom + 0.25));
  $('zoom-out').addEventListener('click', () => setZoom(zoom - 0.25));
  $('zoom-reset').addEventListener('click', resetView);
  $('display-brightness').addEventListener('input', applyDisplayAdjustments);
  $('display-contrast').addEventListener('input', applyDisplayAdjustments);
  $('display-reset').addEventListener('click', () => resetDisplayAdjustments(hasResult));
  $('overlay-amount').addEventListener('input', (event) => {
    const amount = Math.max(0, Math.min(100, Number(event.target.value) || 0));
    $('overlay-value').textContent = `${amount}%`;
    $('output-heading').textContent = amount === 0 ? outputBaseHeading : (amount === 100 ? '输入影像 · 叠加对照' : '输入与合成 · 叠加对照');
    $('output-caption').textContent = amount === 0 ? outputBaseCaption : (amount === 100 ? '当前显示输入影像' : `输入叠加 ${amount}%`);
    const output = $('output-viewport').querySelector('img');
    if (output) output.alt = amount === 0 ? outputBaseAlt : (amount === 100 ? '输入影像的叠加对照' : `合成影像叠加 ${amount}% 输入影像`);
    if (overlayImage) overlayImage.style.opacity = String(amount / 100);
  });
  viewports().forEach(installPanControls);
  window.addEventListener('resize', () => {
    renderView();
    if (activeDrag) {
      const bounds = movementBounds(activeDrag.viewport);
      activeDrag.boundX = bounds.x;
      activeDrag.boundY = bounds.y;
    }
  });
  $('refresh-status').addEventListener('click', () => refreshStatus(true));
  history = window.OpenLHistory?.create({ onSelect: (entry) => {
    if (busy) return false;
    restoreHistory(entry);
    return true;
  } }) || null;
  refreshStatus();
})();
