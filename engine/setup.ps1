param(
    [string]$Python = "D:\miniconda3\python.exe"
)

$ErrorActionPreference = "Stop"
$EngineDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $EngineDir ".venv\Scripts\python.exe"

if (-not (Test-Path $Python)) { throw "Python not found: $Python" }
if (-not (Test-Path $VenvPython)) {
    & $Python -m venv --system-site-packages (Join-Path $EngineDir ".venv")
    if ($LASTEXITCODE -ne 0) { throw "venv creation failed" }
}
& $VenvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed" }
& $VenvPython -m pip install -r (Join-Path $EngineDir "requirements.txt")
if ($LASTEXITCODE -ne 0) { throw "engine dependency install failed" }

& $VenvPython -c "import numpy, pydicom, PIL, torch, segmentation_models_pytorch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available()); print('smp', segmentation_models_pytorch.__version__); print('numpy', numpy.__version__, 'pydicom', pydicom.__version__, 'Pillow', PIL.__version__)"
if ($LASTEXITCODE -ne 0) { throw "engine import check failed" }
