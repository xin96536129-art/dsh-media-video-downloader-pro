import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { DSH_HOME } from './engines/paths.mjs'
import { overlapsPrivate } from './observe/paths.mjs'

const manual = () => new Error('无法确认已安全移入 Windows 回收站，请手动定位文件并检查回收站')
const media = /^\.(mp4|mkv|webm|m4a|mp3|flv|mov|jpg|jpeg|png|webp|avif|gif|opus|ogg)$/i
function check(ok) { if (!ok) throw manual() }

function local(path) {
  check(typeof path === 'string' && /^[a-z]:\\./i.test(path) && path.length < 260 && path === resolve(path))
  for (const part of path.slice(3).split('\\')) {
    check(!/[<>:"/|?*\x00-\x1f\p{Cs}]|[ .]$/u.test(part) &&
      !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)|^\$recycle\.bin$|\.\{[\da-f-]{36}\}$/i.test(part))
  }
}

async function verify(root, path, stamp) {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    check((await lstat(dir)).isDirectory())
  }
  check(await realpath(path) === path && await realpath(root) === root)
  check(!await overlapsPrivate([root, path]))
  for (const dir of [DSH_HOME, process.env.DSH_PROFILE_DIR, process.env.VLENS_WORK_DIR || join(tmpdir(), 'dsh-media-video-downloader-pro')].filter(Boolean)) {
    const physical = await realpath(dir).catch(e => { if (e.code !== 'ENOENT') throw e })
    for (const base of [resolve(dir), physical].filter(Boolean)) {
      check(!path.toLowerCase().startsWith(base.toLowerCase().replace(/\\?$/, '\\')))
    }
  }
  const st = await lstat(path, { bigint: true })
  check(st.isFile() && st.nlink === 1n && st.size > 0n && st.ino > 0n &&
    stamp === [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].join(':'))
}

// Fixed Windows PowerShell/STA bridge. No confirmation auto-accept, no fallback.
// IFileOperation::PreDeleteItem must veto a Shell downgrade to permanent deletion
// (same TSF check as Electron's platform_util_win.cc). Keep parent directory
// handles open without delete sharing; Shell itself requires delete sharing on
// the leaf, so validate the actual Shell item again in the callback.
const script = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellItem {
  void BindToHandler(); void GetParent();
  void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string path);
}
// Uncalled slots preserve vtable order; never invoke placeholder signatures.
[ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFileOperation {
  void Advise(); void Unadvise(); void SetOperationFlags(uint flags);
  void SetProgressMessage(); void SetProgressDialog(); void SetProperties(); void SetOwnerWindow();
  void ApplyPropertiesToItem(); void ApplyPropertiesToItems(); void RenameItem(); void RenameItems();
  void MoveItem(); void MoveItems(); void CopyItem(); void CopyItems();
  void DeleteItem(IShellItem item, ISink sink); void DeleteItems(); void NewItem();
  void PerformOperations(); void GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool aborted);
}
[ComVisible(true), Guid("04B0F1A7-9490-44BC-96E1-4296A31252E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ISink {
  void StartOperations(); void FinishOperations(int hr);
  void PreRenameItem(uint f, IntPtr a, IntPtr b); void PostRenameItem(uint f, IntPtr a, IntPtr b, int hr, IntPtr c);
  void PreMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c); void PostMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d);
  void PreCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c); void PostCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d);
  [PreserveSig] int PreDeleteItem(uint f, IShellItem item);
  void PostDeleteItem(uint f, IntPtr item, int hr, IntPtr dest);
  void PreNewItem(uint f, IntPtr a, IntPtr b); void PostNewItem(uint f, IntPtr a, IntPtr b, IntPtr c, uint d, int hr, IntPtr e);
  void UpdateProgress(uint a, uint b); void ResetTimer(); void PauseTimer(); void ResumeTimer();
}
[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class RecycleOne : ISink {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr ctx, ref Guid iid, out IShellItem item);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr sa, uint mode, uint flags, IntPtr tpl);
  [StructLayout(LayoutKind.Sequential)] struct Info {
    public uint attrs, birthLo, birthHi, accessLo, accessHi, writeLo, writeHi, volume, sizeHi, sizeLo, links, idHi, idLo;
  }
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long birth, access, write, change; public uint attrs; }
  [DllImport("kernel32.dll")] static extern bool GetFileInformationByHandle(SafeFileHandle h, out Info info);
  [DllImport("kernel32.dll")] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int kind, out Basic info, int size);
  static ulong Pair(uint hi, uint lo) { return ((ulong)hi << 32) | lo; }
  static long Ns(long t) { return checked((t - 116444736000000000L) * 100); }
  static void Require(bool ok) { if (!ok) throw new InvalidOperationException(); }
  string path, stamp;
  bool started;
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle h, System.Text.StringBuilder output, uint size, uint flags);
  static bool InBin(SafeFileHandle original, DriveInfo drive) {
    // The shell's PostDeleteItem destination can be null on a successful move.
    // Verify the original open handle, not just disappearance of the old name.
    var output = new System.Text.StringBuilder(1024);
    uint length = GetFinalPathNameByHandle(original, output, (uint)output.Capacity, 0);
    if (length == 0 || length >= output.Capacity) return false;
    var sid = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
    var prefix = @"\\?\" + drive.Name + @"$Recycle.Bin\" + sid + @"\";
    var final = output.ToString();
    return final.StartsWith(prefix + "$R", StringComparison.OrdinalIgnoreCase) && final.IndexOf('\\', prefix.Length) == -1;
  }
  SafeFileHandle Pin(string p, bool dir) {
    // OPEN_REPARSE_POINT | BACKUP_SEMANTICS; no data writes through this handle.
    var h = CreateFile(p, 128, dir ? 3u : 5u, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    try {
      Info i; Basic t;
      Require(GetFileInformationByHandle(h, out i));
      Require((i.attrs & 0x410) == (dir ? 16 : 0));
      if (!dir) {
        Require(i.links == 1 && (i.attrs & 0x1007) == 0);
        Require(GetFileInformationByHandleEx(h, 0, out t, Marshal.SizeOf(typeof(Basic))));
        Require(stamp == String.Join(":", i.volume, Pair(i.idHi,i.idLo), Ns(t.birth), Ns(t.change), Ns(t.write), Pair(i.sizeHi,i.sizeLo)));
      }
      return h;
    } catch { h.Dispose(); throw; }
  }
  void Verify(IShellItem item) {
    string current; item.GetDisplayName(0x80058000, out current); // SIGDN_FILESYSPATH
    Require(current == path);
    using (Pin(current, false)) {}
  }
  public int PreDeleteItem(uint f, IShellItem item) {
    const uint TSF_DELETE_RECYCLE_IF_POSSIBLE = 0x80;
    try {
      Require(!started && (f & TSF_DELETE_RECYCLE_IF_POSSIBLE) != 0);
      started = true; Verify(item); return 0;
    } catch { return unchecked((int)0x80004004); } // E_ABORT
  }
  public void PostDeleteItem(uint f, IntPtr item, int hr, IntPtr dest) {}
  public void StartOperations() {} public void FinishOperations(int hr) {}
  public void PreRenameItem(uint f, IntPtr a, IntPtr b) { throw new NotSupportedException(); }
  public void PostRenameItem(uint f, IntPtr a, IntPtr b, int hr, IntPtr c) {}
  public void PreMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c) { throw new NotSupportedException(); }
  public void PostMoveItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d) {}
  public void PreCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c) { throw new NotSupportedException(); }
  public void PostCopyItem(uint f, IntPtr a, IntPtr b, IntPtr c, int hr, IntPtr d) {}
  public void PreNewItem(uint f, IntPtr a, IntPtr b) { throw new NotSupportedException(); }
  public void PostNewItem(uint f, IntPtr a, IntPtr b, IntPtr c, uint d, int hr, IntPtr e) {}
  public void UpdateProgress(uint a, uint b) {} public void ResetTimer() {} public void PauseTimer() {} public void ResumeTimer() {}
  public void Run(string file, string version) {
    path = file; stamp = version;
    var drive = new DriveInfo(Path.GetPathRoot(path));
    Require(drive.DriveType == DriveType.Fixed && drive.DriveFormat == "NTFS");
    var pins = new List<SafeFileHandle>();
    try {
      var parent = drive.Name;
      foreach (string part in Path.GetDirectoryName(path).Substring(parent.Length).Split('\\')) {
        parent = Path.Combine(parent, part); pins.Add(Pin(parent, true));
      }
      pins.Add(Pin(path, false));
      Guid iid = typeof(IShellItem).GUID; IShellItem item;
      SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item); Verify(item);
      var op = (IFileOperation)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("3AD05575-8857-4850-9277-11B85BDB8E09")));
      const uint FOFX_RECYCLEONDELETE = 0x00080000, FOFX_EARLYFAILURE = 0x00100000;
      // SILENT | NOERRORUI | NORECURSION | NO_CONNECTED_ELEMENTS | WANTNUKEWARNING
      op.SetOperationFlags(FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | 0x7404);
      Console.Out.WriteLine("READY"); Console.Out.Flush();
      Require(Console.In.ReadLine() == "COMMIT");
      Verify(item); op.DeleteItem(item, this); op.PerformOperations();
      bool aborted; op.GetAnyOperationsAborted(out aborted);
      Require(started && !aborted && InBin(pins[pins.Count - 1], drive));
      Console.Out.WriteLine("RECYCLED");
    } finally { foreach (var pin in pins) pin.Dispose(); }
  }
}
'@
$file=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
[RecycleOne]::new().Run($file,[Console]::In.ReadLine())`

export async function recycleFile({ root, path, guard, stamp }) {
  const system = process.env.SystemRoot
  check(process.platform === 'win32' && typeof guard === 'function')
  local(system); local(root); local(path)
  check(path.startsWith(root + '\\') && media.test(extname(path)))
  const authorize = () => { const ok = guard(); check(ok === undefined || ok === true) }
  authorize()
  await verify(root, path, stamp).catch(() => { throw manual() })
  const cwd = join(system, 'System32', 'WindowsPowerShell', 'v1.0')
  await new Promise((done, reject) => {
    const child = spawn(join(cwd, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      cwd, windowsHide: true, timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: system, WINDIR: system, TEMP: process.env.TEMP, TMP: process.env.TMP,
        PSModulePath: join(cwd, 'Modules'), PATH: join(system, 'System32') },
    })
    let output = '', committed = false, closed = false
    const fail = () => {
      if (!closed && !committed) child.kill()
      closed = true; child.stdin.destroy(); reject(manual())
    }
    child.once('error', fail); child.stdin.on('error', fail); child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8').on('data', async chunk => {
      output += chunk
      if (output.length > 64) return fail()
      if (output !== 'READY\r\n') return
      try {
        await verify(root, path, stamp)
        if (closed) return
        authorize()
        committed = true
        child.stdin.end('COMMIT\n')
      } catch { fail() }
    })
    child.once('close', code => {
      closed = true
      if (code === 0 && committed && output === 'READY\r\nRECYCLED\r\n') done()
      else fail()
    })
    child.stdin.write(Buffer.from(path).toString('base64') + '\n' + stamp + '\n')
  }).catch(() => { throw manual() })
  check(await lstat(path).then(() => false, e => e.code === 'ENOENT'))
  return { recycled: true }
}
