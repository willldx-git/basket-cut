const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FilePickerError, createPlatformFilePicker, pickerCommand, validateSelection } = require('../electron/platform-file-picker.cjs');

test('平台文件选择器使用固定程序和参数，不通过 shell 拼接路径', () => {
  assert.deepEqual(pickerCommand('darwin', 'video'), { command: 'osascript', args: ['-e', 'POSIX path of (choose file with prompt "选择视频")'] });
  assert.equal(pickerCommand('win32', 'output').command, 'powershell.exe');
  assert.deepEqual(pickerCommand('linux', 'output'), { command: 'zenity', args: ['--file-selection', '--directory', '--title=选择导出目录'] });
});

test('选择结果只接受真实支持视频和真实目录', context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'basketcut-picker-'));
  const video = path.join(root, 'game.webm');
  const note = path.join(root, 'note.txt');
  fs.writeFileSync(video, 'video'); fs.writeFileSync(note, 'note');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(validateSelection(video, 'video'), fs.realpathSync(video));
  assert.equal(validateSelection(root, 'output'), fs.realpathSync(root));
  assert.throws(() => validateSelection(note, 'video'), error => error instanceof FilePickerError && error.code === 'PICKER_UNSUPPORTED_VIDEO');
  assert.throws(() => validateSelection('relative.mp4', 'video'), error => error.code === 'PICKER_INVALID_RESULT');
});

test('用户取消返回 null，系统程序缺失明确失败', async () => {
  const cancelled = createPlatformFilePicker({ platform: 'darwin', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('cancelled'), { code: 1 }), '', 'User canceled. (-128)'); } });
  assert.equal(await cancelled.selectVideo(), null);
  const unavailable = createPlatformFilePicker({ platform: 'linux', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('missing'), { code: 'ENOENT' }), ''); } });
  await assert.rejects(unavailable.selectVideo(), error => error.code === 'PICKER_UNAVAILABLE');
  const failed = createPlatformFilePicker({ platform: 'darwin', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true }), ''); } });
  await assert.rejects(failed.selectVideo(), error => error.code === 'PICKER_FAILED');
  const scriptError = createPlatformFilePicker({ platform: 'darwin', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('script'), { code: 1 }), '', 'syntax error'); } });
  await assert.rejects(scriptError.selectVideo(), error => error.code === 'PICKER_FAILED');

  const linuxCancelled = createPlatformFilePicker({ platform: 'linux', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('cancelled'), { code: 1 }), '', ''); } });
  assert.equal(await linuxCancelled.selectVideo(), null);
  const linuxFailed = createPlatformFilePicker({ platform: 'linux', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('crashed'), { code: 1 }), '', 'Gtk initialization failed'); } });
  await assert.rejects(linuxFailed.selectVideo(), error => error.code === 'PICKER_FAILED');
  const windowsFailed = createPlatformFilePicker({ platform: 'win32', execFile(_command, _args, _options, callback) { callback(Object.assign(new Error('powershell failed'), { code: 1 }), '', ''); } });
  await assert.rejects(windowsFailed.selectVideo(), error => error.code === 'PICKER_FAILED');
});
