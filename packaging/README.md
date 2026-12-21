# 弗兰肯斯坦内测版 0.1.2

桌面和命令行共用本地执行引擎。模型请求仅允许本机 WorkBuddy 的 HY4 Flash 免费版。安装包不含账号、网关、密钥、历史会话或评测题。无法核实免费条件时停止模型请求，不自动换模型或转付费。仍可查看本地记录、运行自检。

## 安装与升级

先退出应用和本地服务，保存工作区、应用资料与 SQLite 一致性备份。若旧任务在执行，先核对状态和未完成操作。不要让两个版本轮流打开同一活动数据库。

macOS 安装器要求 13 或更新版本，通用 PKG 安装到“应用程序”中的 Frankenstein Beta。Windows 安装器面向 Windows 10 或更新版本的 x64 机器，安装到当前用户的 Programs 目录，从开始菜单启动。构建没有发行商证书签名，macOS 应用使用本地临时签名，安装包未经公证，系统可能拒绝安装。Apple Silicon 是本次运行验证平台。Intel 与原生 Windows 上的运行、命令隔离和系统密钥存储仍待实机验证。

在包含两份安装器及随附文件的目录校验完整性。只有单个平台的文件时，可逐项比对 SHA256SUMS.txt 中对应行。校验和只能检查文件内容是否一致。

```sh
shasum -a 256 -c SHA256SUMS.txt
```

## 首次使用

先运行离线自检。应用内部使用随包运行时。项目要求的编译器、包管理器和依赖需要由项目环境提供。部分命令、MCP 和实验后端依赖 macOS 系统隔离工具。自检返回 unavailable 表示该项缺少环境条件。

```sh
app="/Applications/Frankenstein Beta.app/Contents/MacOS/Frankenstein Beta"
"$app" --frankenstein-cli doctor
"$app" --frankenstein-cli --desktop channel status
```

打开应用后可先跳过配置。需要运行任务时，在“模型”中添加 WorkBuddy 网关，或使用已存在的同名连接。填写本机模型接口，例如 `http://127.0.0.1:8317/v1`，实际端口以本机配置为准。保存后设置自己的网关密钥，点击“同步模型”。窗口以目录提供的可用限制为准，可手动降低角色预算。测试连接与同步模型只查目录，不能证明免费。

点击“核对免费条件”只读本机计费记录，不发起模型调用。这一步检查本机用户目录下 workbuddy-gateway 的实时费率缓存、账号调度状态、零扣费凭证、较新请求的完整性及本地未决记录。本版要求适用账号无可消费付费余额。目录、费率及零扣费样本需在两小时内，账号状态需在两分钟内。不能确认条件时保留检查点。不要编辑网关记录、重发未知请求或用付费模型补跑。

在“会话”中新建会话，选择获准的工作目录、权限和预算，在一条消息中给出目标、指定资料和允许的验证手段。只有获准外发给该模型的内容才应放入任务。运行中可补充指令、暂停、恢复或取消。打开“任务详情与记录”的“需求”页查看变更、责任节点、验收结果、证据和未决项。候选预览或部分完成不代表已写入工作区。

## 命令行与状态

安装版使用 `--desktop` 读取桌面的任务、加密连接和设置。省略该参数时使用独立 CLI 数据目录，默认位于用户目录的 .frankenstein。两种模式不自动复制密钥和任务。下面是 macOS 示例，task_id 使用任务列表中的实际编号。

```sh
frank_desktop() { "$app" --frankenstein-cli --desktop "$@"; }
frank_desktop task list
frank_desktop task status "$task_id"
frank_desktop task trace "$task_id"
frank_desktop task replay "$task_id"
```

`channel status` 输出 JSON。eligible 表示本地计费证据是否满足条件，实际派发时还会核对模型目录和每次响应。reason 为 rate 表示缺少可信费率、期限或近期零扣费记录，status 表示网关状态缺失或过期，account 表示账号条件不全，gap 表示后续请求记录有缺口，unresolved 表示未决操作之后缺少有效凭证。verified 只反映检查时刻。该命令本身不会向服务商发送请求。账单未知不折算为零。

以下 run 示例会创建新会话。仅在确认工作区、模型使用权限和免费状态后执行。旧任务续接应使用原编号。

```sh
frank_desktop run "根据 README 中的本地约定修复失败的测试，保持原接口，允许运行 node --test。" --workspace "$project" --policy sandbox --tokens 80000 --timeout-ms 600000
frank_desktop task steer "$task_id" "保留原有导出名称。" --request-id "change-01"
frank_desktop task pause "$task_id"
frank_desktop task resume "$task_id"
```

同一补充指令重试沿用同一 request-id。在线暂停使用 resume。进程中断后，先用 status 查 runId、seq 与 unresolved。只有未决操作已经清空且版本一致时才可 `task recover "$task_id" "$run_id" "$seq"`。不要对同一工作重新 run。取消用 `task cancel "$task_id"`。取消不会撤回早已发出的请求，费用不明的任务仍显示待核对。核对进度用 status，replay 只读取历史记录。

## 源码运行和回退

源码版需要 Node.js 22.22 与 pnpm 10。普通开发入口为 `pnpm desktop` 和 `pnpm --silent cli`。独立 CLI 可在进程环境中提供名为 FRANKENSTEIN_WORKBUDDY_API_KEY 的密钥。只传引用，勿将真实密钥写进命令或源码。已有网关时跳过添加步骤。

```sh
pnpm install --frozen-lockfile
pnpm --silent cli doctor
pnpm --silent cli provider list
pnpm --silent cli provider add WorkBuddy http://127.0.0.1:8317/v1 ENV://FRANKENSTEIN_WORKBUDDY_API_KEY --workbuddy
pnpm --silent cli model sync
pnpm --silent cli channel status
```

桌面配置位于 Electron 用户资料目录，Engine 保存数据库与加密资料，Workspace 是默认工作目录。另选的项目要分别备份。源码维护工具的 db 变量必须指向 frankenstein.db 文件，snapshot 必须是新建备份路径。备份与回退前先退出全部读写该数据的进程。先单独保留新版数据、最新工作目录和未决记录。回退时使用与目标旧版匹配的升级前备份，核对同目录摘要并恢复关联应用资料。整库恢复会替换备份之后的数据库内容，不能撤回已产生的外部效果。

```sh
pnpm migrate -- status --db "$db" --json
pnpm migrate -- backup --db "$db" --out "$snapshot" --json
# 仅在决定回退且新版数据另有备份时执行
pnpm migrate -- restore --db "$db" --backup "$snapshot" --confirm
```

在具备 Apple 构建工具和 NSIS 3 的 macOS 上运行 `pnpm release:beta`。若 makensis 不在 PATH 中，设置 MAKENSIS 及 NSISDIR。首次构建会下载并核对 Electron。成品写入 release/0.1.2-beta，拒绝覆盖已有目录。仅校验暂存内容可运行 `node packaging/build.mjs --stage-only`。依赖版本见 dependencies.json，授权正文见 THIRD-PARTY-NOTICES.txt。

## 诊断

窗口右上角的“导出日志”只在本机保存 ZIP，不自动上传。manifest.json 包含版本、平台、时间和记录数量。desktop.jsonl 记录启动、退出、接口耗时与异常，runs.jsonl、audit.jsonl、actions.jsonl、operations.jsonl 分别记录状态、审计、模型操作和执行结果。可按包内匿名编号与 UTC 时间关联。导出排除请求正文、原始命令输出、截图和密钥。分享前请自行检查，避免附带项目文件、完整对话或个人凭据。
