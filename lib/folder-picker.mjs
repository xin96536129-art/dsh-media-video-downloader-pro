/**
 * 原生文件夹选择器（宿主侧，仅由面板「更改保存路径」按需调用）。
 *
 * - Windows：优先 IFileOpenDialog（资源管理器风格）；失败回退 FolderBrowserDialog。
 * - macOS：osascript choose folder；Linux：zenity / kdialog。
 * - 不把用户输入拼进脚本：初始目录走环境变量；结果走 UTF-8 base64 stdout。
 * - 同一时间只允许一个对话框；用户取消返回 { ok:true, canceled:true }。
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

let activePicker = false
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

function isDir(p) {
  try { return Boolean(p) && existsSync(p) && statSync(p).isDirectory() } catch { return false }
}

function killTree(child) {
  if (!child || !child.pid) return
  try {
    if (process.platform === 'win32') {
      const k = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      k.on('error', () => { try { child.kill() } catch { /* ignore */ } })
    } else child.kill('SIGKILL')
  } catch { try { child.kill() } catch { /* ignore */ } }
}

/** 运行子进程，返回 { code, stdout, stderr, spawnError, timedOut }。 */
function runCapture(cmd, args, { env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(cmd, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolvePromise({ code: -1, stdout: '', stderr: String(e?.message || e), spawnError: e })
      return
    }
    const out = []
    const err = []
    let done = false
    let spawnError = null
    let timedOut = false
    const timer = setTimeout(() => {
      if (done) return
      timedOut = true
      killTree(child)
    }, timeoutMs)
    child.stdout?.on('data', (d) => out.push(Buffer.from(d)))
    child.stderr?.on('data', (d) => err.push(Buffer.from(d)))
    child.on('error', (e) => { spawnError = e })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolvePromise({
        code: typeof code === 'number' ? code : -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        spawnError, timedOut,
      })
    })
  })
}

/* Windows：现代 IFileOpenDialog（FOS_PICKFOLDERS）；只做 COM 调用，标题/初始目录由参数传入。 */
const WINDOWS_PS = String.raw`$ErrorActionPreference = 'Stop'
$initial = $env:VLENS_PICK_INITIAL
$title = '选择保存文件夹'
$okLabel = '选择此文件夹'
$modern = @'
using System;
using System.Runtime.InteropServices;
public static class VLensFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  public class FileOpenDialogRCW { }
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int fdap);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, out IntPtr ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  private static extern int SHCreateItemFromParsingName([MarshalAs(UnmanagedType.LPWStr)] string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);
  [DllImport("ole32.dll")]
  private static extern void CoTaskMemFree(IntPtr pv);
  public static string Pick(string title, string okLabel, string initial) {
    IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogRCW();
    uint options;
    dialog.GetOptions(out options);
    options |= 0x00000020u | 0x00000040u | 0x00000800u | 0x02000000u;
    dialog.SetOptions(options);
    dialog.SetTitle(title);
    dialog.SetOkButtonLabel(okLabel);
    if (!string.IsNullOrEmpty(initial)) {
      try {
        Guid riid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        IShellItem folder;
        if (SHCreateItemFromParsingName(initial, IntPtr.Zero, ref riid, out folder) == 0) {
          dialog.SetFolder(folder);
          Marshal.ReleaseComObject(folder);
        }
      } catch { }
    }
    int hr = dialog.Show(IntPtr.Zero);
    if (hr == unchecked((int)0x800704C7)) { Marshal.ReleaseComObject(dialog); return null; }
    if (hr != 0) { Marshal.ReleaseComObject(dialog); Marshal.ThrowExceptionForHR(hr); }
    IShellItem result;
    dialog.GetResult(out result);
    IntPtr namePtr;
    result.GetDisplayName(0x80058000u, out namePtr);
    string path = Marshal.PtrToStringUni(namePtr);
    CoTaskMemFree(namePtr);
    Marshal.ReleaseComObject(result);
    Marshal.ReleaseComObject(dialog);
    return path;
  }
}
'@
$path = $null
try {
  Add-Type -TypeDefinition $modern -Language CSharp
  $path = [VLensFolderPicker]::Pick($title, $okLabel, $initial)
} catch {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = $title
    $dlg.ShowNewFolderButton = $true
    if ($initial -and (Test-Path -LiteralPath $initial -PathType Container)) { $dlg.SelectedPath = $initial }
    if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $path = $dlg.SelectedPath }
    $dlg.Dispose()
  } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 2
  }
}
if ($path) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path)) | Write-Output }
exit 0`

async function pickWindows(initial) {
  const encoded = Buffer.from(WINDOWS_PS, 'utf16le').toString('base64')
  const env = { ...process.env, VLENS_PICK_INITIAL: isDir(initial) ? initial : '' }
  const r = await runCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env })
  if (r.spawnError) return { ok: false, code: 'unsupported', message: '找不到 powershell.exe，无法打开文件夹选择器' }
  if (r.timedOut) return { ok: false, code: 'timeout', message: '文件夹选择超时，已取消' }
  if (r.code !== 0) {
    return { ok: false, code: 'failed', message: '无法打开系统文件夹选择器：' + (r.stderr.trim().split(/\r?\n/).slice(-1)[0] || ('退出码 ' + r.code)) }
  }
  const b64 = r.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || ''
  if (!b64) return { ok: true, canceled: true }
  let decoded = ''
  try { decoded = Buffer.from(b64, 'base64').toString('utf8').trim() } catch { return { ok: false, code: 'failed', message: '文件夹选择器返回了无法识别的内容' } }
  if (!decoded) return { ok: true, canceled: true }
  return { ok: true, path: resolve(decoded) }
}

async function pickMac(initial) {
  const script = 'POSIX path of (choose folder with prompt "选择保存文件夹")'
  const r = await runCapture('osascript', ['-e', script], { env: process.env })
  if (r.spawnError) return { ok: false, code: 'unsupported', message: '找不到 osascript，无法打开文件夹选择器' }
  if (r.timedOut) return { ok: false, code: 'timeout', message: '文件夹选择超时，已取消' }
  if (r.code !== 0) {
    if (/user canceled|-128/i.test(r.stderr || '')) return { ok: true, canceled: true }
    return { ok: false, code: 'failed', message: '无法打开系统文件夹选择器' }
  }
  const p = r.stdout.trim()
  return p ? { ok: true, path: resolve(p) } : { ok: true, canceled: true }
}

async function pickLinux(initial) {
  const argsZ = ['--file-selection', '--directory', '--title=选择保存文件夹']
  if (isDir(initial)) argsZ.push('--filename=' + initial.replace(/\/?$/, '/'))
  let r = await runCapture('zenity', argsZ, { env: process.env })
  if (!r.spawnError) {
    if (r.timedOut) return { ok: false, code: 'timeout', message: '文件夹选择超时，已取消' }
    if (r.code === 0) return r.stdout.trim() ? { ok: true, path: resolve(r.stdout.trim()) } : { ok: true, canceled: true }
    if (r.code === 1) return { ok: true, canceled: true }
    return { ok: false, code: 'failed', message: '无法打开系统文件夹选择器' }
  }
  const argsK = ['--getexistingdirectory', isDir(initial) ? initial : '', '--title', '选择保存文件夹']
  r = await runCapture('kdialog', argsK, { env: process.env })
  if (r.spawnError) return { ok: false, code: 'unsupported', message: '当前系统未安装 zenity / kdialog，无法打开文件夹选择器，请手动输入路径' }
  if (r.timedOut) return { ok: false, code: 'timeout', message: '文件夹选择超时，已取消' }
  if (r.code === 0) return r.stdout.trim() ? { ok: true, path: resolve(r.stdout.trim()) } : { ok: true, canceled: true }
  if (r.code === 1) return { ok: true, canceled: true }
  return { ok: false, code: 'failed', message: '无法打开系统文件夹选择器' }
}

/**
 * 打开系统文件夹选择器。
 * @param {{ current?: string }} [options]
 * @returns {Promise<{ok:true,path:string}|{ok:true,canceled:true}|{ok:false,code:string,message:string}>}
 */
export async function pickFolder({ current = '' } = {}) {
  if (activePicker) return { ok: false, code: 'busy', message: '已有文件夹选择窗口打开中，请先完成它' }
  activePicker = true
  try {
    const initial = isDir(current) ? current : ''
    if (process.platform === 'win32') return await pickWindows(initial)
    if (process.platform === 'darwin') return await pickMac(initial)
    if (process.platform === 'linux') return await pickLinux(initial)
    return { ok: false, code: 'unsupported', message: '当前系统不支持文件夹选择器，请手动输入路径' }
  } catch (e) {
    return { ok: false, code: 'failed', message: String(e?.message || e) }
  } finally {
    activePicker = false
  }
}
