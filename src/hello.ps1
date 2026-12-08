# Helper de hello-env: usa una clave RSA del proveedor de Windows Hello
# ("Microsoft Passport Key Storage Provider"). La clave vive en el TPM, no se
# puede exportar y cada descifrado exige el gesto de Windows Hello.
#
# Protocolo: la entrada (si la hay) llega en base64 por stdin y la salida sale
# en base64 por stdout. Los errores van a stderr como "HR=0xXXXXXXXX mensaje".
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('create', 'encrypt', 'decrypt', 'delete', 'exists', 'supported')]
  [string]$Op,
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Za-z0-9_.-]{1,64}$')]
  [string]$Key,
  [string]$Message = ''
)
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public class HelloEnvException : Exception {
  public HelloEnvException(int hr, string message) : base(message) { HResult = hr; }
}

public static class HelloEnvNgc {
  const string ProviderName = "Microsoft Passport Key Storage Provider";
  const int NTE_BAD_KEYSET = unchecked((int)0x80090016);
  const int NTE_NO_KEY = unchecked((int)0x8009000D);
  const int NTE_EXISTS = unchecked((int)0x8009000F);
  const int NCRYPT_PAD_PKCS1_FLAG = 0x2;
  const int NCRYPT_ALLOW_ALL_USAGES = 0x00ffffff;
  const int NGC_CACHE_AUTH_MANDATORY = 0x1;

  [DllImport("ncrypt.dll", CharSet = CharSet.Unicode)]
  static extern int NCryptOpenStorageProvider(out IntPtr phProvider, string pszProviderName, int dwFlags);
  [DllImport("ncrypt.dll", CharSet = CharSet.Unicode)]
  static extern int NCryptCreatePersistedKey(IntPtr hProvider, out IntPtr phKey, string pszAlgId, string pszKeyName, int dwLegacyKeySpec, int dwFlags);
  [DllImport("ncrypt.dll", CharSet = CharSet.Unicode)]
  static extern int NCryptOpenKey(IntPtr hProvider, out IntPtr phKey, string pszKeyName, int dwLegacyKeySpec, int dwFlags);
  [DllImport("ncrypt.dll", CharSet = CharSet.Unicode)]
  static extern int NCryptSetProperty(IntPtr hObject, string pszProperty, byte[] pbInput, int cbInput, int dwFlags);
  [DllImport("ncrypt.dll")]
  static extern int NCryptFinalizeKey(IntPtr hKey, int dwFlags);
  [DllImport("ncrypt.dll")]
  static extern int NCryptEncrypt(IntPtr hKey, byte[] pbInput, int cbInput, IntPtr pPaddingInfo, byte[] pbOutput, int cbOutput, out int pcbResult, int dwFlags);
  [DllImport("ncrypt.dll")]
  static extern int NCryptDecrypt(IntPtr hKey, byte[] pbInput, int cbInput, IntPtr pPaddingInfo, byte[] pbOutput, int cbOutput, out int pcbResult, int dwFlags);
  [DllImport("ncrypt.dll")]
  static extern int NCryptDeleteKey(IntPtr hKey, int dwFlags);
  [DllImport("ncrypt.dll")]
  static extern int NCryptFreeObject(IntPtr hObject);
  [DllImport("user32.dll")]
  static extern IntPtr GetForegroundWindow();

  static void Check(int hr, string what) {
    if (hr != 0) throw new HelloEnvException(hr, what);
  }

  static string FullName(string name) {
    string sid = WindowsIdentity.GetCurrent().User.Value;
    return sid + "//hello-env//" + name;
  }

  static IntPtr OpenProvider() {
    IntPtr prov;
    Check(NCryptOpenStorageProvider(out prov, ProviderName, 0), "No se pudo abrir el proveedor de Windows Hello");
    return prov;
  }

  static void SetBytes(IntPtr h, string prop, byte[] value) {
    Check(NCryptSetProperty(h, prop, value, value.Length, 0), "No se pudo fijar la propiedad " + prop);
  }
  static void SetInt(IntPtr h, string prop, int value) { SetBytes(h, prop, BitConverter.GetBytes(value)); }
  static bool TrySetInt(IntPtr h, string prop, int value) {
    byte[] b = BitConverter.GetBytes(value);
    return NCryptSetProperty(h, prop, b, b.Length, 0) == 0;
  }
  static void SetUi(IntPtr h, string message) {
    IntPtr hwnd = GetForegroundWindow();
    byte[] hb = IntPtr.Size == 8 ? BitConverter.GetBytes(hwnd.ToInt64()) : BitConverter.GetBytes(hwnd.ToInt32());
    NCryptSetProperty(h, "HWND Handle", hb, hb.Length, 0);
    if (!string.IsNullOrEmpty(message)) {
      byte[] mb = Encoding.Unicode.GetBytes(message + "\0");
      NCryptSetProperty(h, "Use Context", mb, mb.Length, 0);
    }
  }

  static IntPtr OpenKey(IntPtr prov, string name) {
    IntPtr key;
    int hr = NCryptOpenKey(prov, out key, FullName(name), 0, 0);
    if (hr == NTE_BAD_KEYSET || hr == NTE_NO_KEY) throw new HelloEnvException(NTE_BAD_KEYSET, "No existe la clave de Windows Hello '" + name + "'");
    Check(hr, "No se pudo abrir la clave '" + name + "'");
    return key;
  }

  public static bool Exists(string name) {
    IntPtr prov = OpenProvider();
    try {
      IntPtr key;
      int hr = NCryptOpenKey(prov, out key, FullName(name), 0, 0);
      if (hr == NTE_BAD_KEYSET || hr == NTE_NO_KEY) return false;
      Check(hr, "No se pudo abrir la clave '" + name + "'");
      NCryptFreeObject(key);
      return true;
    } finally { NCryptFreeObject(prov); }
  }

  public static void Create(string name, string message) {
    IntPtr prov = OpenProvider();
    try {
      IntPtr key;
      int hr = NCryptCreatePersistedKey(prov, out key, "RSA", FullName(name), 0, 0);
      if (hr == NTE_EXISTS) throw new HelloEnvException(hr, "La clave '" + name + "' ya existe");
      Check(hr, "No se pudo crear la clave '" + name + "'");
      try {
        SetInt(key, "Length", 2048);
        SetInt(key, "Key Usage", NCRYPT_ALLOW_ALL_USAGES);
        // Pedir Windows Hello en CADA uso, sin cachear el gesto.
        if (!TrySetInt(key, "NgcCacheType", NGC_CACHE_AUTH_MANDATORY))
          TrySetInt(key, "NgcCacheTypeProperty", NGC_CACHE_AUTH_MANDATORY);
        SetUi(key, message);
        Check(NCryptFinalizeKey(key, 0), "No se pudo crear la clave '" + name + "'");
      } finally { NCryptFreeObject(key); }
    } finally { NCryptFreeObject(prov); }
  }

  public static void Delete(string name) {
    IntPtr prov = OpenProvider();
    try {
      IntPtr key = OpenKey(prov, name);
      // NCryptDeleteKey libera el handle aunque falle.
      Check(NCryptDeleteKey(key, 0), "No se pudo borrar la clave '" + name + "'");
    } finally { NCryptFreeObject(prov); }
  }

  public static byte[] Encrypt(string name, byte[] input) {
    IntPtr prov = OpenProvider();
    try {
      IntPtr key = OpenKey(prov, name);
      try {
        int size;
        Check(NCryptEncrypt(key, input, input.Length, IntPtr.Zero, null, 0, out size, NCRYPT_PAD_PKCS1_FLAG), "No se pudo cifrar");
        byte[] output = new byte[size];
        Check(NCryptEncrypt(key, input, input.Length, IntPtr.Zero, output, output.Length, out size, NCRYPT_PAD_PKCS1_FLAG), "No se pudo cifrar");
        Array.Resize(ref output, size);
        return output;
      } finally { NCryptFreeObject(key); }
    } finally { NCryptFreeObject(prov); }
  }

  public static byte[] Decrypt(string name, byte[] input, string message) {
    IntPtr prov = OpenProvider();
    try {
      IntPtr key = OpenKey(prov, name);
      try {
        SetUi(key, message);
        int size;
        Check(NCryptDecrypt(key, input, input.Length, IntPtr.Zero, null, 0, out size, NCRYPT_PAD_PKCS1_FLAG), "No se pudo descifrar");
        byte[] output = new byte[size];
        Check(NCryptDecrypt(key, input, input.Length, IntPtr.Zero, output, output.Length, out size, NCRYPT_PAD_PKCS1_FLAG), "No se pudo descifrar");
        Array.Resize(ref output, size);
        return output;
      } finally { NCryptFreeObject(key); }
    } finally { NCryptFreeObject(prov); }
  }
}
'@

function Read-Input {
  $text = [Console]::In.ReadToEnd().Trim()
  return [Convert]::FromBase64String($text)
}

# Windows Hello configurado (PIN, huella o cara) para este usuario.
function Test-HelloSupported {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Security.Credentials.KeyCredentialManager, Windows.Security.Credentials, ContentType = WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } | Select-Object -First 1
  $task = $asTask.MakeGenericMethod([bool]).Invoke($null, @([Windows.Security.Credentials.KeyCredentialManager]::IsSupportedAsync()))
  $task.Wait()
  return $task.Result
}

# Cadena de procesos que llevó hasta aquí, del más externo al más cercano,
# p. ej. "WindowsTerminal > powershell > node" o "claude > bash > node".
# Solo informativa: un programa que llame a NCrypt directamente puede poner otro texto.
function Get-Ancestry {
  try {
    $byId = @{}
    foreach ($p in Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate) { $byId[[int]$p.ProcessId] = $p }
    $names = New-Object System.Collections.Generic.List[string]
    $current = $byId[[int]$PID]
    $cut = $false
    for ($i = 0; $i -lt 10 -and $current; $i++) {
      $parent = $byId[[int]$current.ParentProcessId]
      # Padre que ya terminó (o PID reutilizado por un proceso más nuevo):
      # Windows no guarda más allá, la cadena queda cortada.
      if (-not $parent -or $parent.CreationDate -gt $current.CreationDate) { $cut = $true; break }
      $name = [IO.Path]::GetFileNameWithoutExtension($parent.Name)
      # Procesos del sistema: aquí empieza la sesión, no aportan nada.
      if ($name -in @('explorer', 'sihost', 'svchost', 'services', 'wininit', 'winlogon', 'userinit', 'RuntimeBroker')) { break }
      if ($name -notin @('conhost', 'cmd') -and ($names.Count -eq 0 -or $names[$names.Count - 1] -ne $name)) { $names.Add($name) }
      $current = $parent
    }
    $names.Reverse()
    $text = $names -join ' > '
    if ($cut) { $text = "(origen desconocido) > $text" }
    return $text
  } catch { return '' }
}

try {
  if ($Op -eq 'decrypt') {
    $chain = Get-Ancestry
    if ($chain) { $Message = "$Message`nLanzado desde: $chain" }
  }
  if ($Op -eq 'supported') {
    [Console]::Out.Write($(if (Test-HelloSupported) { 'yes' } else { 'no' }))
    exit 0
  }
  Add-Type -TypeDefinition $source -Language CSharp
  switch ($Op) {
    'create'  { [HelloEnvNgc]::Create($Key, $Message) }
    'delete'  { [HelloEnvNgc]::Delete($Key) }
    'exists'  { [Console]::Out.Write($(if ([HelloEnvNgc]::Exists($Key)) { 'yes' } else { 'no' })) }
    'encrypt' { [Console]::Out.Write([Convert]::ToBase64String([HelloEnvNgc]::Encrypt($Key, (Read-Input)))) }
    'decrypt' { [Console]::Out.Write([Convert]::ToBase64String([HelloEnvNgc]::Decrypt($Key, (Read-Input), $Message))) }
  }
  exit 0
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  [Console]::Error.Write(('HR=0x{0:X8} {1}' -f $e.HResult, $e.Message))
  exit 2
}
