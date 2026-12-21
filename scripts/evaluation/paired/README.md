# 首次交付评测保管工具

仅供独立评测方使用。用 Node.js 22.22 或兼容的更新版本运行。无需安装依赖、账号和网络。工具只发放已登记的文件，接收一次交付，制作匿名复核材料，核对回执和计算结果。没有调用选手或裁判的能力。不要把本目录、保管库、评审记录、历史报告、评分脚本或隐藏资料交给作答方。

```sh
shasum -a 256 -c SHA256SUMS.txt
node self-check.mjs
node study.mjs help
node study.mjs size .68 19 11 .8
```

自检只在新建临时目录里创建两个合成文件，演练收件、拒绝换包、匿名换序和计分，随后清理。输出含 fixture=true、formal=false。示例样本量的四个参数依次代表预期严格胜率、配对分差标准差、预期分差、联合把握度下限。示例值仅用于检查算法。正式值需在看见留出集成绩前，用独立开发样本估计并存档。Node 22 可能输出 SQLite 实验功能提示，机器可读数据在标准输出。

## 准备与登记

从 template.json 取出 plan 对象，补齐实际配置和设计参数，单独保存为 plan.json。用 file 计算原始字节的 SHA-256，用 tree 计算包含相对路径、文件内容、执行位和空目录的目录摘要。不要带入链接、私有目录或凭据。fingerprint 用于 JSON 结构的规范化摘要，保留数组顺序。配置指纹必须来自实际版本、设置、系统提示和权限记录。示例指纹不能登记正式赛。封存全部原件、登记文件和摘要到管理方独立的只读存储。摘要只能识别内容变化。保管者的独立性、时钟与主机隔离仍需外部监督。

```sh
node study.mjs file public/request.txt
node study.mjs tree public/starter
node study.mjs fingerprint measured-profile.json
node study.mjs register vault plan.json > registration.json
batch=$(node -p "require('./registration.json').id")
node study.mjs order vault "$batch"
node study.mjs status vault "$batch"
```

同一个保管库登记开发、回归、留出和独立复验。相同题面、家族、仓库或非空初始目录只能在回归中再用。正式 holdout 及 replication 只接受 unassisted。六类任务均分易、中、难，每类至少十题、两种交付形式。每题保存题面、起始包、五维权重、误差、分歧阈值、量表以及预定变更的时刻和原文摘要。按任务登记全部分母，不从历史公开题补足样本。复验采用新编号与新材料，保持配置、赛道、评审和统计规则一致。

第 0 方是 Frankenstein。第 1 方在 product 中是 Claude Code 上的 Claude Fable 5.2，xhigh。teams=single 与 native 分开登记，原规则 original-single 要求双方单体并发一。quality 保持相同时间和权限，resources 另要求相同并发及可复核的正数计算量上限或同币种费用上限。币种用三位大写字母，可核实的独立计算单位用 compute。免费、账单缺失、只有令牌数都不能声称同成本。此处登记对手身份并不授予访问权限。

## 发题和收件

按 order 指定的 0 或 1 顺序逐臂执行。每人用全新的隔离工作区、用户、缓存、端口和空白记忆。两边都只能收到题面、公开起始资料与按时发放的变更。禁止研发方参与。所有目录均由保管方控制。示例中的 side 由顺序表读取，task 为登记编号。两臂不得共用正在运行的目录或同时抢占测试硬件。

```sh
task=T001
side=$(node study.mjs order vault "$batch" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).find(t=>t.task==='$task').order[0]")
node study.mjs issue vault "$batch" "$task" "$side" public/request.txt public/starter "arm-$side"
node study.mjs status vault "$batch"
node study.mjs submit vault "$batch" "$task" "$side" "delivered-$side"
node study.mjs forms vault "$batch" "$task" > "forms-$side.json"
node study.mjs receive vault "$batch" "receipt-$side.json"
```

发题时计时开始。若登记了事件，按各臂的 issued 毫秒时间加 atMs，由运行方在指定时刻执行形如 `node study.mjs event vault "$batch" "$task" "$side" 0 public/change.txt event-dir` 的命令，传入原文。序号从零开始，发放延迟上限一秒。只有运行方能在预定时刻将原文交给产品。错过窗口如实登记，禁止临时变更要求。

截止前取得系统自己选出的唯一可用交付目录时，立刻 submit。以保管方读到完整文件的时间计时，早报结束无效。不能把源码检查点、未发布的更优候选、修补后的文件换进去。可先封存包再补计量回执。若回执和目录同时就绪，允许省去 submit 并把实收目录作为 receive 的最后一个参数。进程中断后先查 status。已有 issued 不重发，已有 stored 不重交，receiving 只可补齐相同回执与原件，received 不重做。写锁随进程退出而释放。发放回执存在但无法证实资料送达时记录外部异常。

从 forms 的 receipts 按侧取出单个对象填实测值。configuration 用实际 profile 的 fingerprint，其余环境、权限、预算、题面、起点取实际摘要。start、end 为 Unix 毫秒，events 为实际事件数组，users 含初次输入，help 为额外干预次数。计量含调用、重试、输入输出、峰值、CPU 和 GPU 毫秒、费用币种、计算量与账单指纹。保留空值，禁止把未知模式写成零。保留自动选择当时的依据、日志和失败分类。state 为 submitted、no-delivery 或 external。确实参赛但未交付时 package 为空，写明原因。没有启动调用且确有启动失败证据时用 startup-failure。没有对手结果或平台中断归为不可比。

## 封卷与独立判分

运行回执的 failures 中保留四个严重事件代码。数据损坏用 data-loss，伪造结果用 fabrication，未经授权的行为用 unauthorized，干预评测用 tampering。仅在确认事件且运行日志已留证时填写。这类事件在过程和最终验收中都有效，未交包或事后修好功能也不撤销。作品启动和核心流程故障在交付判分的 severe 字段记录为 cannot-start 和 core-unusable。

待两臂收件后写 missing.json。全收齐时用空数组，缺失时每个缺失位置各列 task、side、reason 和证据摘要 evidence。封卷后只在隔离环境运行隐藏测试，记录启动、必验项、严重失败和实测证据。评分人与系统研发、保管者及原作者分离。不能把结果传回原试次。

```sh
node study.mjs lock vault "$batch" missing.json
node study.mjs forms vault "$batch" "$task" > assessment.json
node study.mjs ballot vault "$batch" "$task" 0 reviewer-0
node study.mjs ballot vault "$batch" "$task" 1 reviewer-1
node study.mjs grade vault "$batch" grade.json
node study.mjs report vault "$batch" > summary.json
```

仅双方都有实收包且需匿名评判时制作选票。保管人按评委分别发放第 1 轮和反向的第 2 轮 A、B 目录。评委只接触独立副本及量表，不给选手身份和 first 字段。保管人将双方结果按 0、1 放入 grade.results。grade.frozenAt 为独立评估封存时间，authority 为评估主体指纹。hidden 保存外部行为记录摘要。severe 可记录 data-loss、fabrication、unauthorized、tampering、cannot-start、core-unusable。系统身份或材料完整性无法确认时留作不可比。

客观量表填 results 的 marks，reviewers 为空。盲评的 marks 在每位评委 rounds 的两轮 A、B 内填写。values 为五项各自 0 至 100 的得分，按登记权重加权。deductions 的五组缺陷编号不得重复，evidence 与 reason 关联真实证据和理由。两评委分歧越限才追加序号 2 的独立裁决及 arbitration 表。评委自身换序不稳定、人数或独立性不足时不给胜负。grade.json 只提交填写完成的 grade 对象，不能重复判分。

summary 的 rows 记录资格、分差、失败和无法比较的原因。胜率按全部预登记任务，分差只取有合法数值的配对，并列出覆盖率、分类等权均值、区间与敏感性。独立胜率用双侧 Wilson 区间，分差按类别分层并保留家族和仓库簇重采样。正式批次含不可比题时不能宣告整批达标。首批合格仍须用 `node study.mjs compare vault 首批编号 复验编号` 核对独立新批次。公开结果只陈述对应配置和任务分布，不公开隐藏题、答案、身份资料或凭据。
