# MAMA-SYNTH single-fold inference

This adapter runs only published `CV_0.pt` from [VBoussot/mama-synth](https://huggingface.co/VBoussot/mama-synth), licensed CC BY-NC 4.0. It is a single fold; it does not reproduce the published five-fold, four-flip ensemble. It synthesizes the peak-enhancement target, not a tumour segmentation.

## Setup (Windows PowerShell)

```powershell
./engine/setup.ps1
./engine/download_weights.ps1
```

The venv uses system site packages to reuse the available CUDA-enabled PyTorch install. Override the interpreter with `-Python <path>` if needed. Weights are downloaded separately and verified against SHA256 `97656b1d61fbcb6ae57cde45d994579be129e94d0e425046a45a6198adf6f4a4`.

## Python API

```python
import numpy as np
from engine import SingleFoldPredictor

predictor = SingleFoldPredictor()  # CUDA when available, otherwise CPU
prediction: np.ndarray = predictor.infer(input_2d)
```

`infer` accepts a nonempty 2D NumPy-compatible array already normalized with `(raw - 107.41193853581365) / 219.96180535228203`. Its final orientation must match the official preprocessing output, with the thorax at the bottom. The original volume preprocessing rotates its extracted slice 90 degrees counterclockwise; do not blindly repeat that rotation on already aligned inputs. The predictor places the input at the top-left of a 512x512 canvas, pads only bottom and right with `-1`, and returns a float32 image cropped to the original shape. Inputs larger than 512 on either axis are rejected.

The server adapter calls `SingleFoldPredictor` with a normalized array. For caller-provided research input, the current service processes the array and creates preview PNGs in memory; it does not write the submitted array or result to disk. The fixed public sample follows a separate path and writes local preview snapshots. The service does not verify that caller-provided data is authorized, de-identified, correctly oriented, or medically valid.

The setup is intentionally local to this directory. No pretrained encoder weights are fetched (`encoder_weights=None`).
