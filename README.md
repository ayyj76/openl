# OpenL 乳腺 MRI 虚拟增强原型

这是一个本地运行的乳腺 MRI 影像合成研究原型。用户可选择同一公开病例中的五张增强前切片，运行单折 MAMA-SYNTH 模型并查看合成影像；工作台支持并排与分割线对照、同步缩放平移、亮度对比度调节、会话内结果切换和 PNG/JSON 导出。另有缓存示例和符合页面要求的 NPY 研究输入。

## 运行环境

- Windows 10/11、Python 3.10+、Git；首次下载模型权重需联网。
- PyTorch 及其 CUDA 版本由本机安装。没有可用 NVIDIA GPU 时，PyTorch 可使用 CPU，但首次推理会更慢。
- Python 包：`segmentation-models-pytorch==0.5.0`、`pydicom>=3.0,<4.0`，以及 PyTorch、NumPy、Pillow。项目测试还需要 Node.js。
- 默认配置复用 `D:\miniconda3\python.exe` 的 PyTorch、NumPy 和 Pillow。使用其他解释器时，请先在该解释器中准备这些基础包，再运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\engine\setup.ps1 -Python C:\path\to\python.exe
```

安装模型适配器依赖并下载、校验权重：

```powershell
powershell -ExecutionPolicy Bypass -File .\engine\download_weights.ps1
```

完成后双击 `start-local.cmd`，或在 PowerShell 启动：

```powershell
.\start-local.cmd
```

页面地址是 `http://127.0.0.1:8765/`。服务只绑定本机回环地址。若要手动选端口：

```powershell
.\engine\.venv\Scripts\python.exe .\server.py --port 8766 --open-browser
```

停止服务请在运行服务的终端按 Ctrl+C。

## 一分钟演示流程

1. 在“选择公开切片”中选一张影像。
2. 点击“运行实时推理”，等待输入影像与模型合成结果出现。第一次运行需要加载模型。
3. 在并排视图查看影像，可放大并拖动任一图像同步平移。
4. 切换到“分割线”，拖动分割线，或聚焦分割线后用左右方向键调整；需要时也可使用右图叠加滑块。
5. 导出对照图，再切换左侧的本次会话记录。

“载入缓存示例”可在模型未就绪时展示已有结果；界面会标明它是缓存。缓存不是当前页面刚执行的推理。导出的对照 PNG 由原始输入预览和合成预览并排生成，不包含页面缩放、叠加或亮度调节效果。会话记录最多八条，只保存在当前页面内存中，刷新或关闭后消失。

## 项目说明

本原型解决的是“如何在本机运行公开模型，并直观检查输入影像与合成结果”的演示问题。项目使用 MAMA-SYNTH 公开模型的一个 CV_0 fold，对公开 I-SPY 2 增强前乳腺 MRI 切片执行二维图像合成；选择输入后，服务调用模型生成对应预览，工作台提供影像查看、结果切换和导出。当前不是世界模型，也未复现论文报告的多折多翻转集成。数据选择方式、模型设置、样本来源和功能范围见[项目说明](docs/project-description.md)及[原型记录](docs/prototype.md)。

## 数据、权重和使用范围

五张公开 DICOM 切片来自 TCIA I-SPY 2 同一增强前序列，实例号、哈希、引用与 CC BY 4.0 信息见 [`data/public_samples/manifest.json`](data/public_samples/manifest.json)。默认切片 36 也保存在 `data/ispy2_pre.dcm`。缓存影像、缓存证据和文件映射记录在 `data/outputs/`。

模型权重从 [BreizhCT SAM Synth](https://huggingface.co/VBoussot/mama-synth) 单独下载，按 SHA-256 校验；权重不放在仓库中。权重采用 CC BY-NC 4.0。非商业许可对具体比赛提交或奖金场景的适用范围不明确，需向权利人确认。

当前结果没有通过本项目的配对增强后目标验证。输入 DICOM 也没有经过原研究完整的体数据转换和方向处理流程，因此输出不能用来评估医学性能、诊断或指导治疗。NPY 入口仅接受按页面格式和四项确认要求准备的数据，服务在内存中处理自选数组；使用者需确认数据有权使用并正确去标识和预处理。

## 验证

自动测试：

```powershell
.\engine\.venv\Scripts\python.exe -m unittest discover -s tests -v
node --test tests/*.js
```

在 Edge 中已实际检查缓存示例，以及切片 24 和 48 的本地推理、会话切换、键盘分割线、缩放和对照 PNG 导出。该检查与自动测试都不是模型准确性或临床验证。完整范围和验证日期见[原型记录](docs/prototype.md)。

## 进度记录

按每周两次、每次约两分钟的节奏更新[项目进度](docs/progress.md)：记录本周完成内容、遇到的问题、下一步及需要导师协助之处。历史阶段和当前状态见该文件。
