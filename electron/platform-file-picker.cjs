const fs = require('node:fs');
const path = require('node:path');
const { execFile: defaultExecFile } = require('node:child_process');
const { DEFAULT_VIDEO_EXTENSIONS } = require('./local-file-registry.cjs');

class FilePickerError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function execute(execFile, command, args, platform) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        if (error.code === 'ENOENT') reject(new FilePickerError('PICKER_UNAVAILABLE', '系统文件选择器不可用'));
        else if (error.code === 1 && !error.killed && (
          (platform === 'darwin' && /User canceled|-128/.test(String(stderr || '')))
          || (platform !== 'darwin' && platform !== 'win32' && !String(stderr || '').trim())
        )) resolve(null);
        else reject(new FilePickerError('PICKER_FAILED', '系统文件选择器暂时无法完成操作'));
        return;
      }
      resolve(String(stdout || '').trim() || null);
    });
  });
}

function pickerCommand(platform, kind) {
  if (platform === 'darwin') {
    const statement = kind === 'video'
      ? 'POSIX path of (choose file with prompt "选择视频")'
      : 'POSIX path of (choose folder with prompt "选择导出目录")';
    return { command: 'osascript', args: ['-e', statement] };
  }
  if (platform === 'win32') {
    const script = kind === 'video'
      ? "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.OpenFileDialog; $d.Title='选择视频'; $d.Filter='视频文件|*.mp4;*.mov;*.m4v;*.avi;*.mkv;*.webm'; if($d.ShowDialog() -eq 'OK'){[Console]::Out.Write($d.FileName)}"
      : "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='选择导出目录'; if($d.ShowDialog() -eq 'OK'){[Console]::Out.Write($d.SelectedPath)}";
    return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script] };
  }
  return { command: 'zenity', args: kind === 'video'
    ? ['--file-selection', '--title=选择视频']
    : ['--file-selection', '--directory', '--title=选择导出目录'] };
}

function validateSelection(candidate, kind, fsModule = fs) {
  if (!candidate) return null;
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || /[\r\n\0]/.test(candidate)) {
    throw new FilePickerError('PICKER_INVALID_RESULT', '系统文件选择结果无效');
  }
  let real;
  let stat;
  try { real = fsModule.realpathSync(candidate); stat = fsModule.statSync(real); }
  catch { throw new FilePickerError('PICKER_SELECTION_UNAVAILABLE', kind === 'video' ? '所选视频无法读取' : '所选目录无法使用'); }
  if (kind === 'video') {
    if (!stat.isFile() || !DEFAULT_VIDEO_EXTENSIONS.has(path.extname(real).toLowerCase())) throw new FilePickerError('PICKER_UNSUPPORTED_VIDEO', '请选择支持的视频文件');
  } else if (!stat.isDirectory()) throw new FilePickerError('PICKER_INVALID_DIRECTORY', '请选择有效的导出目录');
  return real;
}

function createPlatformFilePicker(options = {}) {
  const platform = options.platform || process.platform;
  const execFile = options.execFile || defaultExecFile;
  const fsModule = options.fs || fs;
  async function choose(kind) {
    const spec = pickerCommand(platform, kind);
    const selected = await execute(execFile, spec.command, spec.args, platform);
    return validateSelection(selected, kind, fsModule);
  }
  return {
    selectVideo: () => choose('video'),
    selectOutputDirectory: () => choose('output'),
  };
}

module.exports = { FilePickerError, createPlatformFilePicker, pickerCommand, validateSelection };
