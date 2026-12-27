param([string]$Destination = (Join-Path $PSScriptRoot "models\CV_0.pt"))

$ErrorActionPreference = "Stop"
$Url = "https://huggingface.co/VBoussot/mama-synth/resolve/main/CV_0.pt"
$ExpectedSha256 = "97656b1d61fbcb6ae57cde45d994579be129e94d0e425046a45a6198adf6f4a4"
$Parent = Split-Path -Parent $Destination
New-Item -ItemType Directory -Force -Path $Parent | Out-Null
if (-not (Test-Path $Destination)) {
    Invoke-WebRequest -Uri $Url -OutFile $Destination
}
$ActualSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Destination).Hash.ToLowerInvariant()
if ($ActualSha256 -ne $ExpectedSha256) {
    throw "CV_0.pt SHA256 mismatch: expected $ExpectedSha256, got $ActualSha256. File was retained for inspection."
}
Write-Output "Verified CV_0.pt SHA256 $ActualSha256"
