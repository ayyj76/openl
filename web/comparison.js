(() => {
  'use strict';

  const pair = document.getElementById('image-pair');
  const panel = document.querySelector('.results-panel');
  const outputViewport = document.getElementById('output-viewport');
  const inputViewport = document.getElementById('input-viewport');
  const overlayControl = document.getElementById('overlay-amount');
  const toolbar = document.createElement('div');
  toolbar.className = 'compare-actions';
  toolbar.setAttribute('aria-label', '影像对照方式');
  toolbar.innerHTML = '<span class="compare-label">对照方式</span><button type="button" id="compare-side" aria-pressed="true">并排</button><button type="button" id="compare-wipe" aria-pressed="false" disabled>分割线</button><button type="button" id="compare-export" class="compare-export" disabled>导出对照图</button><span class="compare-status" role="status" aria-live="polite"></span>';
  pair.before(toolbar);

  const sideButton = document.getElementById('compare-side');
  const wipeButton = document.getElementById('compare-wipe');
  const exportButton = document.getElementById('compare-export');
  const status = toolbar.querySelector('.compare-status');
  const divider = document.createElement('div');
  divider.className = 'compare-divider';
  divider.tabIndex = 0;
  divider.setAttribute('role', 'slider');
  divider.setAttribute('aria-label', '分割位置，左侧输入影像，右侧合成影像');
  divider.setAttribute('aria-valuemin', '0');
  divider.setAttribute('aria-valuemax', '100');
  divider.setAttribute('aria-orientation', 'horizontal');
  let mode = 'side';
  let split = 50;

  function images() {
    return [inputViewport.querySelector('img'), outputViewport.querySelector('img:not(.comparison-overlay)')];
  }

  function overlay() { return outputViewport.querySelector('img.comparison-overlay'); }

  function renderDivider() {
    const layer = overlay();
    if (!layer || mode !== 'wipe') return;
    layer.style.opacity = '1';
    // The layer is also zoomed and panned; map the fixed viewport divider
    // back into the transformed layer instead of clipping at its own midpoint.
    const viewRect = outputViewport.getBoundingClientRect();
    const layerRect = layer.getBoundingClientRect();
    const boundary = viewRect.left + viewRect.width * split / 100;
    const visible = layerRect.width ? Math.max(0, Math.min(100, (boundary - layerRect.left) / layerRect.width * 100)) : split;
    layer.style.clipPath = `inset(0 ${100 - visible}% 0 0)`;
    divider.style.left = `${split}%`;
    divider.setAttribute('aria-valuenow', String(split));
    divider.setAttribute('aria-valuetext', `输入 ${split}%，合成 ${100 - split}%`);
    if (divider.parentNode !== outputViewport) outputViewport.append(divider);
  }

  function setMode(next) {
    if (next === 'wipe' && !overlay()) return;
    mode = next;
    sideButton.setAttribute('aria-pressed', String(mode === 'side'));
    wipeButton.setAttribute('aria-pressed', String(mode === 'wipe'));
    panel.classList.toggle('compare-split', mode === 'wipe');
    const layer = overlay();
    if (mode === 'wipe') renderDivider();
    else {
      divider.remove();
      if (layer) {
        layer.style.clipPath = '';
        layer.style.opacity = String(Number(overlayControl.value) / 100);
      }
    }
  }

  function refreshAvailability() {
    const [input, output] = images();
    const available = Boolean(input && output && input.complete && output.complete && input.naturalWidth && output.naturalWidth);
    exportButton.disabled = !available;
    wipeButton.disabled = !available || !overlay();
    if (wipeButton.disabled && mode === 'wipe') setMode('side');
    else if (mode === 'wipe') renderDivider();
  }

  function moveDivider(clientX) {
    const rect = outputViewport.getBoundingClientRect();
    if (!rect.width) return;
    split = Math.max(0, Math.min(100, Math.round((clientX - rect.left) / rect.width * 100)));
    renderDivider();
  }
  divider.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    divider.setPointerCapture(event.pointerId);
    moveDivider(event.clientX);
  });
  divider.addEventListener('pointermove', (event) => {
    if (divider.hasPointerCapture(event.pointerId)) moveDivider(event.clientX);
  });
  divider.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') split = Math.max(0, split - 5);
    else if (event.key === 'ArrowRight') split = Math.min(100, split + 5);
    else if (event.key === 'Home') split = 0;
    else if (event.key === 'End') split = 100;
    else return;
    event.preventDefault();
    event.stopPropagation();
    renderDivider();
  });
  sideButton.addEventListener('click', () => setMode('side'));
  wipeButton.addEventListener('click', () => setMode('wipe'));
  window.OpenLComparison = { updateView: renderDivider };
  window.addEventListener('resize', renderDivider);

  exportButton.addEventListener('click', () => {
    const [input, output] = images();
    if (!input || !output) return;
    try {
      const width = Math.max(input.naturalWidth, output.naturalWidth);
      const height = Math.max(input.naturalHeight, output.naturalHeight);
      const header = 48;
      const canvas = document.createElement('canvas');
      canvas.width = width * 2;
      canvas.height = height + header;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建图像');
      ctx.fillStyle = '#10191c';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#f2f7f6';
      ctx.font = 'bold 17px sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText('输入影像', 14, header / 2);
      ctx.fillText('模型合成影像', width + 14, header / 2);
      ctx.drawImage(input, (width - input.naturalWidth) / 2, header + (height - input.naturalHeight) / 2);
      ctx.drawImage(output, width + (width - output.naturalWidth) / 2, header + (height - output.naturalHeight) / 2);
      canvas.toBlob((blob) => {
        if (!blob) { status.textContent = '对照图生成失败，请重试。'; return; }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'openl-comparison.png';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = '已生成对照图。';
      }, 'image/png');
    } catch (_error) {
      status.textContent = '对照图生成失败，请重试。';
    }
  });
  new MutationObserver(refreshAvailability).observe(pair, { childList: true, subtree: true });
  refreshAvailability();
})();
