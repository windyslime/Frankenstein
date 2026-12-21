// Production bundle smoke test. Only the disposable loopback engine is reachable.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const url = process.argv[2];
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('Expected test server on loopback');
app.setPath('userData', process.argv[3]);
app.commandLine.appendSwitch('disable-background-networking');

async function interact(phase,endpoint) {
  const findText = (selector, value) => [...document.querySelectorAll(selector)].find(node => node.textContent.includes(value));
  const find = selector => document.querySelector(selector);
  const waitFor = async (condition, description) => {
    for (let i = 0; i < 150; i++) {
      const result = condition();
      if (result) return result;
      await new Promise(done => setTimeout(done, 40));
    }
    const detail = typeof description === 'function' ? description() : description;
    throw new Error(detail + ' / ' + document.body.innerText.slice(-320));
  };
  const click = async (selector, value) => {
    // The session heading may mount while the previous panel still covers it.
    // Re-query until the current control actually owns the centre hit target.
    const name = value || selector;
    let issue = 'Missing ' + name;
    const el = await waitFor(() => {
      const node = value ? findText(selector, value) : find(selector);
      if (!node || node.disabled) {
        issue = (node ? 'Disabled ' : 'Missing ') + name;
        return;
      }
      node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const b = node.getBoundingClientRect();
      const target = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      if (b.width && b.height && target && node.contains(target)) return node;
      issue = 'Occlusion ' + name + ' / ' + target?.tagName + ' ' + target?.className;
    }, () => issue);
    el.click();
  };
  const sendTask = async text => {
    const field = await waitFor(() => find('textarea[aria-label="输入任务或回复"]'), 'composer');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await click('button[aria-label="发送"]');
  };
  const checkVerdict = (title, local) => {
    const entry = findText('[aria-label="验收证据"]', title)?.closest('.stream-entry');
    const verdict = entry?.textContent || '';
    if (!verdict.includes('验收 1/1') || /审查：|条建议|个必改/.test(verdict))
      throw new Error('Unexpected review or acceptance count for ' + title);
    if (local && (!verdict.includes('工作区未改动') || /已选用|已保留选中版本|仅预览|已保存候选/.test(verdict)))
      throw new Error('Local test run should not claim a delivery');
  };
  const enter=async(selector,text)=>{
    const el=await waitFor(()=>find(selector),selector);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,text);
    el.dispatchEvent(new Event('input',{bubbles:true}));
  };
  if(phase==='onboard'){
    if(!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint))throw Error('Expected a local fixture');
    await waitFor(()=>findText('main','HY4 Flash'),'pinned welcome');
    await click('main button','添加服务商');
    await enter('#np-url',endpoint);
    if(find('#np-name').value!=='WorkBuddy')throw Error('missing pinned gateway');
    await click('button[type=submit]','保存');
    await click('button','设置密钥');
    await enter('input[aria-label="输入 WorkBuddy API Key"]','cli-synthetic-fixture-only');
    await click('button[type=submit]','保存');
    await waitFor(()=>findText('button','更新密钥'),'saved local secret');
    await click('button','核对免费条件');
    await waitFor(()=>document.body.innerText.includes('本地免费条件通过'),'local billing snapshot');
    await click('button','同步模型');
    await waitFor(()=>document.body.innerText.includes('hy4flash-free'),'only the free catalog entry');
    const budget=find('input[aria-label="hy4flash-free角色上下文预算"]');
    if(!budget||budget.value!=='300000'||budget.max!=='300000'||!budget.validity.valid)
      throw Error('Role context was not bounded to the active gateway window');
    if(document.body.innerText.includes('not-allowed'))throw Error('Unexpected model in the catalog');
  }else if(phase==='publish'){
    await click('button[aria-label="会话"]');
    await click('button[aria-label="新建会话"]');
    await enter('input[aria-label="新会话标题"]','配置核对');
    await click('form.session-create-form button[type=submit]');
    await waitFor(()=>findText('h1','配置核对'),'new conversation');
    await sendTask('把 ui.json 里的 tabs 从 2 改为 4，保留其他字段。');
    await waitFor(()=>findText('[aria-label="验收证据"]','ui.json')?.textContent.includes('已选用'),'delivered');
    await click('button[aria-label="任务详情与记录"]');
    await click('[role="tab"]','需求');
    await click('summary','逐项验收');
    await click('summary','已验证通过');
    await waitFor(()=>findText('[aria-label="运行概况"]','ui.json'),'requirement and evidence');
    await waitFor(()=>findText('[aria-label="运行概况"]','已核实 1 次零扣费'),'billing receipt');
    if(/预计剩余|预算 ¥/.test(document.body.innerText))throw Error('Free channel still offers paid credit');
  }else if (phase === 'autonomy') {
    await click('button', '暂时跳过');
    await click('button[aria-label="会话"]');
    await waitFor(() => findText('h1', '本地规则验收'), 'execution session');
    await sendTask('按本地文件改一下运费计算。');
    await waitFor(() => findText('[aria-label="验收证据"]', '单 Agent · 本地验证')?.textContent.includes('已选用'), 'solo delivery');
    await waitFor(() => findText('[aria-label="验收证据"]', 'shipping.js'), 'edited file');
    checkVerdict('单 Agent · 本地验证', false);
  } else if (phase === 'rerun') {
    await sendTask('跑一下项目测试。');
    await waitFor(() => findText('[aria-label="验收证据"]', '本地检查')?.textContent.includes('仅检查'), 'local check');
    checkVerdict('本地检查', true);
    await click('button[aria-label="任务详情与记录"]');
    await click('[role="tab"]', '需求');
    await waitFor(() => findText('[aria-label="运行概况"]', '本地检查')?.textContent.includes('需求 v2'), 'new version');
  } else if (phase === 'startup') {
    await click('button', '暂时跳过');
    await click('button[aria-label="会话"]');
    await waitFor(() => findText('h1', '工作台验收'), 'active session');
    await click('button', '停止本次运行');
    await click('[role="alertdialog"] button', '确认');
    await waitFor(() => !find('.recovery-panel'), 'stop acknowledgement');
    await click('.run-options summary');
    const select = await waitFor(() => find('.run-options select[name="mode"]'), 'options');
    select.value = 'compete';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await click('button', '保存执行选项');
    await waitFor(() => findText('.run-options summary', '竞争'), 'preferences');
    await click('button[aria-label="任务详情与记录"]');
    await click('[role="tab"]', '记录');
    await click('summary', '会话历史');
    await waitFor(() => findText('.run-entry', '用户取消中断任务'), 'event journal');
    await click('[role="tab"]', '上下文');
    await click('summary', '项目记忆与复用检查');
    const field = await waitFor(() => find('textarea[aria-label="长期偏好"]'), 'memory editor');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '沿用原有格式');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await click('button', '保存偏好');
    await waitFor(() => findText('summary', '记忆条目 · 1'), 'memory write');
    await click('summary', '记忆条目');
    await waitFor(() => findText('summary', '沿用原有格式'), 'memory detail');
    await click('[role="tab"]', '需求');
    await waitFor(() => findText('[aria-label="运行概况"]', '已停止'), 'state');
  } else {
    await click('button[aria-label="任务详情与记录"]');
    await click('.run-options summary');
    await waitFor(() => find('.run-options select[name="mode"]'), 'narrow menu');
    for (const s of ['.run-form', '.composer-send-button', '.composer-permissions summary']) {
      const el = find(s);
      const b = el.getBoundingClientRect();
      if (b.x < 0 || b.right > innerWidth + 1 || b.top < 0 || b.bottom > innerHeight + 1 || b.width < 12)
        throw new Error('Offscreen ' + s + JSON.stringify(b.toJSON()));
    }
    await click('button', '保存执行选项');
    await waitFor(() => !find('.run-form'), 'narrow menu close');
  }
  return { phase, width: innerWidth, height: innerHeight };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1360, height: 864, useContentSize: true,
    webPreferences: { backgroundThrottling: false, partition: 'workbench-test', sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const wc = win.webContents;
  wc.session.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  wc.session.webRequest.onBeforeRequest((request, done) => done({ cancel: !request.url.startsWith(url + '/') && !request.url.startsWith('data:') }));
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadURL(url);
  const phases = process.argv[5] === 'onboard' ? ['onboard','publish'] :
    process.argv[5] === 'autonomy' ? ['autonomy', 'rerun'] : ['startup', 'compact'];
  for (const phase of phases) {
    if (phase === 'compact') win.setContentSize(864, 660);
    console.log(JSON.stringify(await wc.executeJavaScript('(' + interact.toString() + ')(...'+JSON.stringify([phase,process.argv[6]])+')')));
    if (process.argv[4]) {
      // The DOM can already contain the verdict while capturePage still sees
      // the previous compositor frame from the running task.
      await wc.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
      fs.mkdirSync(process.argv[4],{recursive:true});
      fs.writeFileSync(path.join(process.argv[4], phase + '.png'), (await wc.capturePage()).toPNG(),{flag:'wx'});
    }
  }
  win.destroy();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
