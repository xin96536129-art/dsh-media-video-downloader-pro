import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'

// Only fixed scripts go on the command line. The input (including file names)
// travels as bytes on stdin; never concatenate user data into PowerShell code.
// Use .NET directly. Auto-loading the Utility module for Add-Type/New-Object
// can block in a minimal environment on Windows Server, even with -NoProfile.
const loadSecurity = "$null=[Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')"
const operations = {
  seal: `${loadSecurity}; $result = [Security.Cryptography.ProtectedData]::Protect($data,$null,"CurrentUser")`,
  open: `${loadSecurity}; $result = [Security.Cryptography.ProtectedData]::Unprotect($data,$null,"CurrentUser")`,
  restrict: `
    $path = [Text.Encoding]::UTF8.GetString($data)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    [IO.Directory]::SetAccessControl($path,$acl)
    $result = [byte[]]@(1)`,
}

export function windowsPrivacy(action, bytes) {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !isAbsolute(root) || !Object.hasOwn(operations, action)) {
    throw new Error('系统凭据保护不可用')
  }
  const exe = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // A Windows pipe can stay open after stdin.end() until the child exits.
  // Send one base64 line so PowerShell never has to wait for pipe EOF.
  const script = `$ErrorActionPreference='Stop'; $PSModuleAutoLoadingPreference='None';
    $data=[Convert]::FromBase64String([Console]::In.ReadLine());
    ${operations[action]}
    [Console]::Out.Write([Convert]::ToBase64String($result))`
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', script], {
      windowsHide: true, timeout: 15000, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: root, WINDIR: root, TEMP: process.env.TEMP, TMP: process.env.TMP },
    })
    let output = ''
    const failed = () => reject(new Error('系统凭据保护失败'))
    child.once('error', failed)
    child.stdin.on('error', failed)
    child.stdout.setEncoding('ascii').on('data', bytes => { output += bytes })
    child.on('close', code => {
      if (code || code === null || !output || !/^[a-zA-Z0-9+/]+=*$/.test(output)) return failed()
      resolve(Buffer.from(output, 'base64'))
    })
    child.stdin.end(bytes.toString('base64') + '\n')
  })
}
