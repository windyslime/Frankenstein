# Frankenstein · 弗兰肯斯坦

**Early alpha · v0.1.0-alpha**

Can a team of models deliver better code than one agent on the same budget? Frankenstein is a local desktop workbench for testing that question. Run a task, inspect competing patches and check the evidence behind a delivery decision.

在同样的预算下，多个模型协作能比单个智能体更可靠地完成开发任务吗？弗兰肯斯坦让你在本地拆解需求、比较候选方案、检查验证记录，并追踪每次尝试的成本。

## Run locally · 本地运行

Use Node.js 22.22 and pnpm 10.29. Start with a disposable copy of a project. Agents can edit files and run commands. Configured providers may receive project content and charge for requests.

建议使用项目副本试跑。智能体能修改文件、执行命令。配置模型服务后，项目内容可能发送到服务商并产生费用。

```sh
git clone https://github.com/windyslime/Frankenstein.git
cd Frankenstein
pnpm install --frozen-lockfile
pnpm dev
```

Open the local URL printed by Vite. Configure a provider in the app before running a model task. For Electron, use `pnpm desktop` in place of `pnpm dev`.

打开 Vite 输出的本地地址，在应用中配置模型服务。桌面模式使用 `pnpm desktop`。先试一个有明确验收条件的小任务，例如在测试项目里修复一个失败用例，再查看实际修改和测试结果。

## Evaluate · 验证

Run `pnpm build` to type-check and build the UI. Run `pnpm test` for the test suite. Compare first attempts separately from retries, and count the cost of failed runs.

比较单智能体和团队时，请统一任务、预算与评分方式，分别报告首次成绩和重试结果。多智能体的收益仍在验证中。


