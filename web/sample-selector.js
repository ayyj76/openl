(() => {
  const list = document.getElementById('sample-list');
  const status = document.getElementById('sample-status');
  let selected = null;
  window.OpenLSamples = { selectedId: () => selected };

  async function loadSamples() {
    try {
      const response = await fetch('/api/samples');
      if (!response.ok) throw new Error('无法读取公开切片');
      const payload = await response.json();
      if (!Array.isArray(payload.samples) || !payload.samples.length) throw new Error('没有可用切片');
      const samples = payload.samples.filter((item) =>
        /^slice-\d+$/.test(item.id) && typeof item.label === 'string' &&
        typeof item.thumbnail_url === 'string' && item.thumbnail_url.startsWith('/api/'));
      if (!samples.length) throw new Error('没有可用切片');
      selected = samples.find((item) => item.id === 'slice-36')?.id || samples[0].id;
      list.replaceChildren();
      for (const sample of samples) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'sample-choice';
        button.dataset.sampleId = sample.id;
        button.setAttribute('aria-pressed', String(sample.id === selected));
        const image = document.createElement('img');
        image.src = sample.thumbnail_url;
        image.alt = '';
        const label = document.createElement('span');
        label.textContent = sample.label;
        button.append(image, label);
        button.addEventListener('click', () => {
          selected = sample.id;
          list.querySelectorAll('.sample-choice').forEach((choice) => {
            choice.setAttribute('aria-pressed', String(choice.dataset.sampleId === selected));
          });
          status.textContent = `已选择${sample.label}，点击运行生成结果。`;
        });
        list.append(button);
      }
      status.textContent = '同一公开病例的不同切片';
    } catch (_error) {
      selected = null;
      status.textContent = '切片列表暂不可用，可使用默认样本运行。';
    }
  }
  loadSamples();
})();
