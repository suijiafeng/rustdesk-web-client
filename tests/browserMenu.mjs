import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const defaultDelay = 300;
const labels = {
  'file-transfer': '文件传输',
  'session-toolbar': '远程控制和工具栏',
  'connection-setup': '连接设置',
  'direct-wss': 'WSS 直连',
  'auto-reconnect': '自动重连',
  'audio-playback': '音频播放',
  'credential-restore': '凭据恢复',
  'decoder-playback': '视频解码',
  diagnostics: '连接诊断',
  'history-connection': '历史连接',
  'home-input': '首页输入',
  'keyboard-release': '键盘按键释放',
  'legacy-migration': '旧版数据迁移',
  'mobile-auto-keyboard': '手机自动键盘',
  'preferences-restore': '偏好设置恢复',
  'video-presentation': '画面显示',
  'wake-lock': '屏幕常亮',
  'webrtc-csp': 'WebRTC 与内容安全策略',
};

// Only suites with several named node:test cases need a second choice.
const cases = {
  'file-transfer': [
    ['desktop', '桌面上传和下载', 'on desktop$'],
    ['phone-portrait', '手机竖屏上传和下载', 'on portrait phone$'],
    ['phone-landscape', '手机横屏上传和下载', 'on landscape phone$'],
    ['desktop-disconnect', '断开桌面后继续下载', '^a file download'],
    ['screen-lock', '锁屏恢复', '^screen lock'],
    ['cancel-login', '取消网关登录', '^cancelling gateway'],
    ['login-retry', '网关登录失败后重试', '^gateway login'],
    ['password-change', '修改密码后续传', '^a changed password'],
    ['large-download', '大文件临时文件清理', '^large downloads'],
  ],
  'direct-wss': [
    ['file-sessions', '独立文件会话', '^static direct WSS'],
    ['fallback', '复用回退连接', '^a desktop reuses'],
  ],
};

function validDelay(value) {
  return /^\d+$/.test(value) && Number(value) <= 2147483647;
}

async function promptArgs(suites) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator]();
  async function ask(prompt) {
    process.stdout.write(prompt);
    const { value, done } = await lines.next();
    const input = value?.trim().toLowerCase();
    return done || input === 'q' ? null : input;
  }
  async function choose(title, choices) {
    console.log('\n' + title + '\n  0  全部');
    choices.forEach(([name, label], i) => console.log(String(i + 1).padStart(3) + '  ' + label + '  ' + name));
    for (;;) {
      const input = await ask(`请选择 0–${choices.length}（回车选全部，q 退出） `);
      if (input === null) return null;
      if (!input || input === '0' || input === '全部') return undefined;
      const choice = /^\d+$/.test(input) ? choices[Number(input) - 1]
        : choices.find(([name, label]) => name === input || label.toLowerCase() === input);
      if (choice) return choice[0];
      console.log('请输入列表中的编号。');
    }
  }
  try {
    const names = [...new Set([...Object.keys(labels), ...suites])].filter(name => suites.includes(name));
    const suite = await choose('浏览器回归', names.map(name => [name, labels[name] ?? name]));
    if (suite === null) return null;
    const args = [suite ?? 'all'];
    if (cases[suite]) {
      const test = await choose(labels[suite], cases[suite]);
      if (test === null) return null;
      if (test) args.push(test);
    }
    for (;;) {
      const input = await ask(`\n回车打开 Chrome（${defaultDelay} 毫秒），输入毫秒数自定义间隔，n 无头，q 退出  `);
      if (input === null) return null;
      if (!input) return args;
      if (input === 'n') return [...args, '--headless'];
      if (validDelay(input)) return [...args, '--delay', input];
      console.log('请输入非负整数、n 或 q。');
    }
  } finally {
    rl.close();
  }
}

export async function chooseBrowserTest(suites, args = []) {
  if (!args.length) {
    args = await promptArgs(suites);
    if (!args) return null;
    console.log('下次可直接运行 npm run browser -- ' + args.join(' '));
  }
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { headless: { type: 'boolean' }, delay: { type: 'string' } },
  });
  if (positionals.length > 2) throw new Error('参数过多，请参照 npm run browser -- file-transfer screen-lock --delay 500。');
  const [name = 'all', id] = positionals;
  const suite = name === 'all' ? undefined : name;
  if (suite !== undefined && !suites.includes(suite)) {
    throw new Error(`未知测试组“${name}”，可选 all、${suites.join('、')}。`);
  }
  const choices = cases[suite] ?? [];
  const entry = choices.find(([key]) => key === id);
  if (id !== undefined && !entry) {
    if (!choices.length) throw new Error(`${name} 不支持指定子用例。`);
    throw new Error(`未知用例“${id}”，可选 ${choices.map(([key]) => key).join('、')}。`);
  }
  if (values.delay !== undefined) {
    if (values.headless) throw new Error('--headless 和 --delay 不能同时使用。');
    if (!validDelay(values.delay)) throw new Error('--delay 需要非负整数，单位为毫秒。');
  }
  return {
    suite, match: entry?.[2], headed: !values.headless,
    delayMs: values.headless ? 0 : Number(values.delay ?? defaultDelay),
  };
}
