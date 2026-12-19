// Production bundle smoke test. Only the disposable loopback engine is reachable.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const url = process.argv[2];
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('Expected test server on loopback');
app.setPath('userData', process.argv[3]);
app.commandLine.appendSwitch('disable-background-networking');

async function interact(phase) {
  const findText = (selector, value) => [...document.querySelectorAll(selector)].find(node => node.textContent.includes(value));
  const find = selector => document.querySelector(selector);
  const waitFor = async (condition, description) => {
    for (let i = 0; i < 150; i++) {
      const result = condition();
      if (result) return result;
      await new Promise(done => setTimeout(done, 40));
    }
    throw new Error(description + ' / ' + document.body.innerText.slice(-320));
  };
  const click = async (selector, value) => {
    const el = await waitFor(() => value ? findText(selector, value) : find(selector), value || selector);
    if (el.disabled) throw new Error('Disabled ' + selector);
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const b = el.getBoundingClientRect();
    const target = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    if (!target || !el.contains(target)) throw new Error('Occlusion ' + (value || selector) + ' / ' + target?.className);
    el.click();
  };
  if (phase === 'startup') {
    await click('button', '暂时跳过');
    await click('button[aria-label="会话"]');
    await waitFor(() => findText('h1', '工作台验收'), 'active session');
    await click('button', '停止本次运行');
    await click('[role="alertdialog"] button', '确认');
    await waitFor(() => !find('.recovery-panel'), 'stop acknowledgement');
    await click('.run-options summary');
    const select = await waitFor(() => find('.run-options select'), 'options');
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
    await waitFor(() => find('.run-options select'), 'narrow menu');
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
  for (const phase of ['startup', 'compact']) {
    if (phase === 'compact') win.setContentSize(864, 660);
    console.log(JSON.stringify(await wc.executeJavaScript('(' + interact.toString() + ')(' + JSON.stringify(phase) + ')')));
    if (process.argv[4]) fs.writeFileSync(path.join(process.argv[4], phase + '.png'), (await wc.capturePage()).toPNG());
  }
  win.destroy();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
