#!/usr/bin/env node
/**
 * Debug CLI. Runs the same connector the plugin uses, without DSH in the loop.
 *
 *   node bin/sync.mjs --headless --max 2 --login-timeout 20
 *   node bin/sync.mjs --max 30            # opens a visible Chrome for login
 */
import path from 'node:path';
import os from 'node:os';
import { XhsSession } from '../src/xhs.mjs';
import { Store } from '../src/store.mjs';

const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const profileDir = value('profile', path.join(os.homedir(), '.dsh', 'xhs-insight', 'chrome-profile'));
const dataFile = value('out', path.join(os.homedir(), '.dsh', 'xhs-insight', 'data.json'));
const maxNotes = Number(value('max', 5));
const loginTimeout = Number(value('login-timeout', 180)) * 1000;

const store = new Store(dataFile);
const session = new XhsSession({ profileDir, headless: flag('headless') });

let exiting = false;
const finish = async (code) => {
  if (exiting) return;
  exiting = true;
  await session.close();
  process.exit(code);
};

process.on('SIGINT', () => finish(130));

try {
  const result = await session.sync({
    maxNotes,
    withComments: !flag('no-comments'),
    loginTimeoutMs: loginTimeout,
    onEvent: e => {
      if (e.type === 'login-required') console.log('需要登录：请在打开的 Chrome 窗口里完成登录（最多等待 ' + loginTimeout / 1000 + ' 秒）…');
      else if (e.type === 'login-ok') console.log('登录态已就绪');
      else if (e.type === 'user') console.log('账号 ID：' + e.userId);
      else if (e.type === 'list') console.log('收藏列表已加载：' + e.count + ' 条');
      else if (e.type === 'scroll') { if (e.count % 10 === 0) console.log('滚动加载中：' + e.count + ' 条'); }
      else if (e.type === 'detail-start') console.log('开始读取详情：' + e.total + ' 条');
      else if (e.type === 'note') console.log(`  [${e.index}/${e.total}] ${e.note.title.slice(0, 28)}`);
      else if (e.type === 'note-error') console.log('  读取失败：' + e.message);
    },
    signal: AbortSignal.timeout(loginTimeout + maxNotes * 15000 + 120000),
  });

  const saved = store.merge(result);
  console.log(`\n完成：本次 ${result.notes.length} 条，库内共 ${saved.notes.length} 条 → ${dataFile}`);
  await finish(0);
} catch (err) {
  console.error('\n失败：' + (err?.message || err));
  await finish(1);
}
