# TCL 1.3.14 发布步骤

本文件是发布负责人的执行清单，生成此文件不代表已构建、签名、部署或发布。仅对已授权的版本发布执行；个人正在运行的安装不由这些脚本自动修改。

## 1. 冻结源码与验证

- 确认 `app/package.json`、`app/package-lock.json` 根及根包、`app/src/desktop/package.json` 为 `1.3.14`。
- 完成客户端、平台协议与真实 PostgreSQL 的相关验证，确认 Energy Desk `1.1.13` 已准备就绪。
- 在 `app` 目录使用 `runtime/node.exe --disable-warning=ExperimentalWarning --test --test-timeout=60000 test/*.test.js` 完整测试，将 UTF-8 输出存为 `verification/dispatch-all-tests.txt`。冻结后不再修改受测源码。
- 执行原运行环境检查和 JavaScript 语法检查。没有测试失败、取消、跳过或 TODO 才继续。
- 后续 Node 验证器内部使用 `python` 解压；在本次 PowerShell 会话将真实 Python 目录前置 PATH。不要依赖 WindowsApps 的别名。当前已发现路径为 `C:\Users\AX\AppData\Local\Python\pythoncore-3.14-64`。

## 2. 干净候选与签名

在 `tcl_ad_tool` 目录执行以下命令；若目标已存在，先调查原因，不自动覆盖既有候选：

```powershell
& 'C:\Users\AX\AppData\Local\Python\pythoncore-3.14-64\python.exe' -X utf8 build_delivery.py --destination 'delivery-candidate/1.3.14/TCL广告投放工具' --clean --launcher-from 'delivery-candidate/1.3.13/TCL广告投放工具'
& 'C:\Users\AX\AppData\Local\Python\pythoncore-3.14-64\python.exe' -X utf8 verify_package_1314.py
& './app/runtime/node.exe' prepare_release.js
& 'C:\Users\AX\AppData\Local\Python\pythoncore-3.14-64\python.exe' -X utf8 verify_package_1314.py
& './app/runtime/node.exe' --disable-warning=ExperimentalWarning verification/verify-dispatch-update-1314.js
```

`build_delivery.py` 先校验官方 Node/Electron 哈希，只打包白名单目录，`--clean` 不带入个人数据。`--launcher-from` 会核验源和图标完全一致，否则应停止调查；它不会修改旧安装。

`verify_package_1314.py` 按最终 `app` 与正式 `1.3.13` ZIP 动态计算变更，并与候选 ZIP 逐字比较。**发布负责人必须检查输出的 addedFiles、removedFiles、changedFiles，确认仅本次授权变更。** 运行时、依赖、更新通道、启动器和更新器必须保持一致。校验还包括版本、CRC、源码、凭据、干净 data 和旧更新器体积上限。

签名程序只读取本机未跟踪的 `.release-keys/update-signing.pem`，在内存中比对公开验证密钥，不输出私钥。发布资产为 `publish/v1.3.14/tcl-ad-tool-1.3.14-win-x64.zip`、`update.json`、`SHA256SUMS.txt`。首次包验证可未签名；签名后必须重新通过验签。

隔离升级使用正式 `1.3.13` 原更新器、原安装器及合成数据库，核对旧 15 张表、数据、配置、钱包和备份，并启动候选 API 检查暂停/钱包锁定状态。禁止真实签名、广播、平台调用和外网业务请求。此检查不代表已替客户安装，也不重复声称验证了原生窗口自动重开。

## 3. 源码镜像与 GitHub

先补齐 `验证报告_1.3.14.md` 的真实测试结果、包哈希及边界，并准备 `publish/v1.3.14/github-release-body.md`。发布正文不包含本地凭据、客户资料或私钥路径。

执行 `verification/prepare-source-release-1314.py` 从已经验签和完成隔离升级的 ZIP 提取 `sourceHashes` 白名单文件到 `source-release/app`，复制本轮维护脚本/文档并增加 README 版本摘要。它再次确认开发源没有在验收后变化，不复制依赖、运行时、数据库、私人配置、ZIP 或密钥；出现源文件删除时要求先核对删除项。

在 `source-release` 检查实际 Git diff、diff --check、凭据扫描，明确列出本轮文件后再 stage/commit。推送 `main` 与真实版本标签 `v1.3.14`，用 `git ls-remote` 对比二者均指向预期提交；不强推、不移动已发布标签。

发布负责人最后执行 `verification/publish-release-1314.py`。该脚本通过现有 Git credential helper 内存读取授权，先比对远程标签提交，再创建草稿、上传三个资产并验证大小和 GitHub SHA-256，全部一致后发布为正式 Latest。已有同名资产若内容不同会拒绝覆盖；发布失败可调查后安全续跑。不要打印 credential helper 的原始输出。

## 4. 发布后核验

```powershell
& './app/runtime/node.exe' verify_online_1_3_14.js
```

脚本核对公开 Latest、标签、正文和恰好三个资产；用正式 `1.3.12`/`1.3.13` 原更新器检测并验签 `1.3.14`，当前版本显示无更新；完整下载约 200 MB ZIP，并将大小/哈希与候选、签名清单、GitHub 摘要交叉核对。最终证据为 `online-update-verification-1.3.14.json`。

发布结果可以追加 `GitHub发布说明.md` 并另行提交，但不得移动已有版本标签。最终说明平台版本/提交、TCL 版本/提交、测试结果和实际客户需要更新客户端；本机没有检测到正在运行的 TCL 实例，不能据此替其他电脑确认已经升级。
