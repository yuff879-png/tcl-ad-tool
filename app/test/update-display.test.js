'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const now = Date.parse('2026-12-11T07:00:00Z');
const megabyte = 1048576;

function updateView() {
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      classList: { add() {}, toggle() {}, remove() {} },
      dataset: {}, style: {}, value: '', textContent: '', hidden: false,
      setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); },
      addEventListener() {}, removeAttribute() {}, setAttribute() {}, scrollTo() {},
    });
    return elements.get(selector);
  }
  const context = vm.createContext({
    document: { querySelector: element, querySelectorAll: () => [], documentElement: element('html'), addEventListener() {} },
    window: { addEventListener() {}, scrollTo() {} }, navigator: {},
    fetch: () => new Promise(() => {}), setTimeout() {}, setInterval() {}, clearTimeout() {}, AbortSignal,
    Date: class extends Date { static now() { return now; } },
  });
  vm.runInContext(source, context, { filename: 'public/app.js' });
  return {
    context, element,
    text: selector => element(selector).textContent,
    render: download => context.renderUpdate({ available: true, currentVersion: '1.3.19', latestVersion: '1.3.20', download }),
  };
}

test('watch updates merge only new addresses into an open draft and retain its revision for save', () => {
  const { context, element } = updateView();
  const original = { watchRevision: 0, watchedAddresses: ['original'], blacklist: [] };
  context.fillConfig(original);
  const editor = element('#watched-addresses');
  context.syncWatchEditor({ watchRevision: 1, watchedAddresses: ['original', 'remote'] });
  assert.equal(editor.value, 'original\nremote');
  editor.value = 'remote\nmanual';
  vm.runInContext('dirty = true', context);
  const newest = { watchRevision: 2, watchedAddresses: ['original', 'remote', 'manual', 'added'] };
  context.syncWatchEditor(newest);
  context.syncWatchEditor(newest);
  context.syncWatchEditor(original);
  assert.equal(editor.value, 'remote\nmanual\nadded');
  const form = context.configInput();
  assert.equal(form.watchRevision, 2);
  assert.deepEqual([...form.watchedAddresses], ['remote', 'manual', 'added']);
  assert.equal(vm.runInContext('dirty', context), true);
});

test('automatic network retry retains progress and hides the last transfer speed', () => {
  const view = updateView();
  const paused = { phase: 'downloading', received: 20 * megabyte, total: 100 * megabyte, percent: 20,
    bytesPerSecond: 2 * megabyte, elapsedMs: 22000, stalledMs: 19000, retryAttempt: 1 };
  view.render({ ...paused, retryAt: new Date(now + 4000).toISOString() });
  assert.equal(view.text('#sidebar-update-status'), '等待网络重试');
  assert.equal(view.text('#sidebar-progress-percent'), '20%');
  assert.equal(view.element('#download-progress-bar').value, 20);
  assert.equal(view.element('#download-update').disabled, true);
  assert.equal(view.text('#download-progress-size'), '20.0 / 100.0 MB · 已用时 22 秒');
  assert.match(view.text('#download-progress-note'), /已保留 20\.0 MB。约 4 秒后自动重试/);

  view.render({ ...paused, retryAt: new Date(now - 1000).toISOString() });
  assert.match(view.text('#download-progress-note'), /正在重新连接/);
  assert.doesNotMatch(view.text('#download-progress-note'), /0 秒/);

  view.render({ ...paused, received: 0, percent: 0, retryAt: null });
  assert.doesNotMatch(view.text('#download-progress-note'), /已保留/);
});

test('resumed downloads report active speed only, and old snapshots can still retry', () => {
  const view = updateView();
  const transfer = { phase: 'downloading', received: 20 * megabyte, resumedBytes: 20 * megabyte,
    total: 100 * megabyte, percent: 20, retryAttempt: 0, bytesPerSecond: 0 };
  view.render(transfer);
  assert.equal(view.text('#download-progress-label'), '正在续传');
  assert.match(view.text('#download-progress-note'), /从 20\.0 MB 继续下载/);
  assert.doesNotMatch(view.text('#download-progress-size'), /MB\/s/);

  view.render({ ...transfer, received: 24 * megabyte, bytesPerSecond: megabyte });
  assert.match(view.text('#download-progress-size'), /24\.0 \/ 100\.0 MB · 平均 1\.00 MB\/s/);

  view.render({ phase: 'downloading', version: '1.3.20', received: 3 * megabyte, total: 100 * megabyte, percent: 3 });
  assert.equal(view.text('#download-progress-label'), '正在下载');
  assert.equal(view.text('#sidebar-update-status'), '正在准备 v1.3.20');

  view.render({ phase: 'error', received: 0, total: 100 * megabyte, error: '连接失败' });
  assert.equal(view.text('#download-update'), '重试下载');
  assert.equal(view.element('#download-update').disabled, false);
  assert.equal(view.text('#update-download-error'), '连接失败');
  assert.doesNotMatch(view.text('#download-progress-note'), /已保留/);
});
