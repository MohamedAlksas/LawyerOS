using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace DiwanScannerHelper
{
    static class Program
    {
        const string HelperVersion = "1.1.0";
        const int ProtocolVersion = 1;
        const string ProtocolHeader = "X-Diwan-Helper-Protocol";
        const int DefaultPollIdleMs = 5000;
        const int DefaultPollActiveMs = 1500;
        const int MaxPollBackoffMs = 30000;
        const int HeartbeatIntervalSec = 15;
        const int HardwareProbeIntervalSec = 120;
        const int WorkerProbeTimeoutSec = 45;
        const int MaxResponseBytes = 1024 * 1024;
        const int MaxPageBytes = 26214400; // 25 MiB
        const int MaxStdoutBytes = 1024 * 1024;
        const int DefaultWorkerTimeoutSec = 90;
        const int MaxCaptureTimeoutSec = 420;
        const int LargeAdfMinPages = 11;
        const int LargeAdfPerPageTimeoutSec = 15;
        static readonly byte[] DpapiEntropy = Encoding.UTF8.GetBytes("diwan:scanner:helper-dpapi:v1");
        static readonly Regex Hex64Re = new Regex("^[0-9a-fA-F]{64}$", RegexOptions.Compiled);
        static readonly Regex DriveAbsExeRe = new Regex(@"^[A-Za-z]:\\.*\.exe$", RegexOptions.Compiled | RegexOptions.IgnoreCase);
        static readonly HashSet<string> AllowedWorkerEnvKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "PATH", "COMPUTERNAME",
            // Non-secret OS constants needed so Windows/COM/TWAIN drivers expand cache paths instead of creating literal %SystemDrive% folders.
            "SYSTEMDRIVE", "PROGRAMDATA", "ALLUSERSPROFILE", "OS", "COMSPEC"
        };

        static volatile bool StopRequested = false;
        static byte[] PinnedCertSha256 = null;

        internal sealed class HelperConfig
        {
            public string Mode = "";
            public string Origin = "";
            public string StateDir = "";
            public string WorkerPath = "";
            public string WorkerSha256 = "";
            public string DeviceLabel = "Office Windows PC";
            public string PairingCode = "";
            public bool AllowLoopbackHttp = false;
            public string CaCertSha256 = "";
            public bool Once = false;
            public int MaxIdlePolls = 0;
            public int PollIntervalMs = 0;
            public string TestSyntheticDir = "";
            public string TestConsent = "";
            public int CaptureTimeoutSec = 0; // unset: allow extra time for a multi-sheet feeder
        }

        sealed class StoredCredential
        {
            public string Origin;
            public string DeviceId;
            public string DeviceLabel;
            public string Token;
        }

        sealed class HttpResult
        {
            public int StatusCode;
            public string Body;
            public bool NetworkError;
            public string ErrorMessage;
        }

        internal sealed class ClaimedJob
        {
            public string JobId;
            public string BatchId;
            public string LeaseId;
            public string LeaseExpiresAt;
            public string Source;
            public string ColorMode;
            public int Dpi;
            public string PaperSize;
            public bool Duplex;
            public int MaxPages;
            public string ConsentSummaryAr;
            public long? RemainingByteBudget;
        }

        sealed class CapturedPage
        {
            public string FilePath;
            public string MimeType;
            public long ByteLength;
            public string Sha256;
        }

        // --- Minimal strict RFC 8259 JSON serializer/parser (pure C# 5, zero extra assemblies) ---

        static string JsonStr(string s)
        {
            if (s == null) return "null";
            StringBuilder sb = new StringBuilder(s.Length + 2);
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\t') sb.Append("\\t");
                else if (c == '\b') sb.Append("\\b");
                else if (c == '\f') sb.Append("\\f");
                else if (c < 0x20) sb.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c);
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }

        sealed class JsonParser
        {
            readonly string _s;
            int _i;

            public JsonParser(string s)
            {
                _s = s ?? "";
                _i = 0;
            }

            public object Parse()
            {
                SkipWs();
                object v = ParseValue();
                SkipWs();
                if (_i != _s.Length) throw new FormatException("Trailing JSON content.");
                return v;
            }

            void SkipWs()
            {
                while (_i < _s.Length)
                {
                    char c = _s[_i];
                    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') _i++;
                    else break;
                }
            }

            object ParseValue()
            {
                SkipWs();
                if (_i >= _s.Length) throw new FormatException("Unexpected end of JSON.");
                char c = _s[_i];
                if (c == '{') return ParseObject();
                if (c == '[') return ParseArray();
                if (c == '"') return ParseString();
                if (c == 't') { Expect("true"); return true; }
                if (c == 'f') { Expect("false"); return false; }
                if (c == 'n') { Expect("null"); return null; }
                if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber();
                throw new FormatException("Unexpected JSON token.");
            }

            void Expect(string literal)
            {
                if (_i + literal.Length > _s.Length || string.CompareOrdinal(_s, _i, literal, 0, literal.Length) != 0)
                    throw new FormatException("Invalid JSON literal.");
                _i += literal.Length;
            }

            Dictionary<string, object> ParseObject()
            {
                Dictionary<string, object> map = new Dictionary<string, object>(StringComparer.Ordinal);
                _i++; // '{'
                SkipWs();
                if (_i < _s.Length && _s[_i] == '}') { _i++; return map; }
                while (true)
                {
                    SkipWs();
                    if (_i >= _s.Length || _s[_i] != '"') throw new FormatException("Expected JSON string key.");
                    string key = ParseString();
                    SkipWs();
                    if (_i >= _s.Length || _s[_i] != ':') throw new FormatException("Expected ':' in JSON object.");
                    _i++;
                    object val = ParseValue();
                    map[key] = val;
                    SkipWs();
                    if (_i >= _s.Length) throw new FormatException("Unterminated JSON object.");
                    if (_s[_i] == '}') { _i++; return map; }
                    if (_s[_i] != ',') throw new FormatException("Expected ',' or '}' in JSON object.");
                    _i++;
                }
            }

            List<object> ParseArray()
            {
                List<object> list = new List<object>();
                _i++; // '['
                SkipWs();
                if (_i < _s.Length && _s[_i] == ']') { _i++; return list; }
                while (true)
                {
                    list.Add(ParseValue());
                    SkipWs();
                    if (_i >= _s.Length) throw new FormatException("Unterminated JSON array.");
                    if (_s[_i] == ']') { _i++; return list; }
                    if (_s[_i] != ',') throw new FormatException("Expected ',' or ']' in JSON array.");
                    _i++;
                }
            }

            string ParseString()
            {
                _i++; // '"'
                StringBuilder sb = new StringBuilder();
                while (_i < _s.Length)
                {
                    char c = _s[_i++];
                    if (c == '"') return sb.ToString();
                    if (c == '\\')
                    {
                        if (_i >= _s.Length) throw new FormatException("Unterminated JSON escape.");
                        char e = _s[_i++];
                        if (e == '"') sb.Append('"');
                        else if (e == '\\') sb.Append('\\');
                        else if (e == '/') sb.Append('/');
                        else if (e == 'b') sb.Append('\b');
                        else if (e == 'f') sb.Append('\f');
                        else if (e == 'n') sb.Append('\n');
                        else if (e == 'r') sb.Append('\r');
                        else if (e == 't') sb.Append('\t');
                        else if (e == 'u')
                        {
                            if (_i + 4 > _s.Length) throw new FormatException("Invalid unicode escape.");
                            string hex = _s.Substring(_i, 4);
                            int code;
                            if (!int.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                                throw new FormatException("Invalid hex unicode escape.");
                            sb.Append((char)code);
                            _i += 4;
                        }
                        else throw new FormatException("Unsupported JSON escape.");
                    }
                    else
                    {
                        sb.Append(c);
                    }
                }
                throw new FormatException("Unterminated JSON string.");
            }

            double ParseNumber()
            {
                int start = _i;
                if (_s[_i] == '-') _i++;
                while (_i < _s.Length && _s[_i] >= '0' && _s[_i] <= '9') _i++;
                if (_i < _s.Length && _s[_i] == '.')
                {
                    _i++;
                    while (_i < _s.Length && _s[_i] >= '0' && _s[_i] <= '9') _i++;
                }
                if (_i < _s.Length && (_s[_i] == 'e' || _s[_i] == 'E'))
                {
                    _i++;
                    if (_i < _s.Length && (_s[_i] == '+' || _s[_i] == '-')) _i++;
                    while (_i < _s.Length && _s[_i] >= '0' && _s[_i] <= '9') _i++;
                }
                double val;
                if (!double.TryParse(_s.Substring(start, _i - start), NumberStyles.Float, CultureInfo.InvariantCulture, out val))
                    throw new FormatException("Invalid JSON number.");
                return val;
            }
        }

        static Dictionary<string, object> TryParseJsonObject(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return null;
            try
            {
                return new JsonParser(raw).Parse() as Dictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        static string GetStr(Dictionary<string, object> map, string key)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return null;
            return val as string;
        }

        static bool GetBool(Dictionary<string, object> map, string key, bool fallback)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || !(val is bool)) return fallback;
            return (bool)val;
        }

        static int GetInt(Dictionary<string, object> map, string key, int fallback)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || !(val is double)) return fallback;
            return (int)Math.Round((double)val);
        }

        static long GetLong(Dictionary<string, object> map, string key, long fallback)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || !(val is double)) return fallback;
            double d = (double)val;
            if (double.IsNaN(d) || double.IsInfinity(d)) return fallback;
            if (d <= 0.0) return 0L;
            if (d >= 26214400.0) return 26214400L;
            return (long)Math.Round(d);
        }

        static Dictionary<string, object> GetObj(Dictionary<string, object> map, string key)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val)) return null;
            return val as Dictionary<string, object>;
        }

        static List<object> GetArr(Dictionary<string, object> map, string key)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val)) return null;
            return val as List<object>;
        }

        static string ParseLastJsonLine(string stdout)
        {
            if (string.IsNullOrEmpty(stdout)) return null;
            string[] lines = stdout.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = lines.Length - 1; i >= 0; i--)
            {
                string trimmed = lines[i].Trim();
                if (trimmed.StartsWith("{") && trimmed.EndsWith("}")) return trimmed;
            }
            return null;
        }

        static void EmitEvent(string jsonObject)
        {
            Console.WriteLine(jsonObject);
        }

        // --- Crypto / Security Helpers ---

        static byte[] HexToBytes(string hex)
        {
            if (string.IsNullOrEmpty(hex) || (hex.Length % 2) != 0) return null;
            byte[] outBytes = new byte[hex.Length / 2];
            for (int i = 0; i < outBytes.Length; i++)
            {
                byte b;
                if (!byte.TryParse(hex.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out b))
                    return null;
                outBytes[i] = b;
            }
            return outBytes;
        }

        static string ComputeSha256Hex(byte[] data)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(data);
                StringBuilder sb = new StringBuilder(digest.Length * 2);
                for (int i = 0; i < digest.Length; i++)
                    sb.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        static string ComputeFileSha256Hex(string filePath)
        {
            FileAttributes attrs = File.GetAttributes(filePath);
            if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
                throw new InvalidOperationException("Target file must be a regular non-reparse file.");
            FileInfo fi = new FileInfo(filePath);
            if (!fi.Exists || fi.Length <= 0L || fi.Length > MaxPageBytes)
                throw new InvalidOperationException("Page file size is outside valid bounds.");

            byte[] buffer = new byte[65536];
            using (FileStream fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 65536))
            using (SHA256 sha = SHA256.Create())
            {
                int read;
                while ((read = fs.Read(buffer, 0, buffer.Length)) > 0)
                {
                    sha.TransformBlock(buffer, 0, read, null, 0);
                }
                sha.TransformFinalBlock(new byte[0], 0, 0);
                byte[] digest = sha.Hash;
                StringBuilder sb = new StringBuilder(digest.Length * 2);
                for (int i = 0; i < digest.Length; i++)
                    sb.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        static byte[] ComputeFileSha256Bytes(string filePath)
        {
            using (FileStream fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA256 sha = SHA256.Create())
            {
                return sha.ComputeHash(fs);
            }
        }

        static bool ConstantTimeEquals(byte[] a, byte[] b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++)
            {
                diff |= a[i] ^ b[i];
            }
            return diff == 0;
        }

        static string ValidateOrigin(string rawOrigin, bool allowLoopbackHttp)
        {
            if (string.IsNullOrEmpty(rawOrigin) || rawOrigin.Trim() != rawOrigin || rawOrigin.EndsWith("/"))
                return null;
            Uri uri;
            if (!Uri.TryCreate(rawOrigin, UriKind.Absolute, out uri)) return null;
            if (!string.IsNullOrEmpty(uri.UserInfo)) return null;
            if (uri.AbsolutePath != "/" || !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment))
                return null;

            string scheme = uri.Scheme.ToLowerInvariant();
            if (scheme == "https")
            {
                return scheme + "://" + uri.Authority;
            }
            if (scheme == "http" && allowLoopbackHttp)
            {
                string host = uri.Host.ToLowerInvariant();
                if (host == "127.0.0.1" || host == "localhost")
                {
                    return scheme + "://" + uri.Authority;
                }
            }
            return null;
        }
        static void ApplyOwnerOnlyAcl(string targetPath, bool isDirectory)
        {
            SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
            if (currentUser == null) throw new InvalidOperationException("Unable to resolve current Windows user SID.");

            if (isDirectory)
            {
                DirectorySecurity ds = new DirectorySecurity();
                ds.SetAccessRuleProtection(true, false);
                ds.AddAccessRule(new FileSystemAccessRule(
                    currentUser,
                    FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None,
                    AccessControlType.Allow));
                Directory.SetAccessControl(targetPath, ds);
            }
            else
            {
                FileSecurity fsSec = new FileSecurity();
                fsSec.SetAccessRuleProtection(true, false);
                fsSec.AddAccessRule(new FileSystemAccessRule(
                    currentUser,
                    FileSystemRights.FullControl,
                    AccessControlType.Allow));
                File.SetAccessControl(targetPath, fsSec);
            }
        }

        static string GetCredentialPath(string stateDir)
        {
            return Path.Combine(stateDir, "device-credential.dpapi");
        }

        static void EnsureStateDir(string stateDir)
        {
            if (string.IsNullOrEmpty(stateDir) || !Path.IsPathRooted(stateDir))
                throw new InvalidOperationException("State directory must be an absolute path.");
            Directory.CreateDirectory(stateDir);
            ApplyOwnerOnlyAcl(stateDir, true);
        }

        static void SaveCredentialDpapi(string stateDir, StoredCredential cred)
        {
            EnsureStateDir(stateDir);
            string json = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"origin\":{0},\"deviceId\":{1},\"deviceLabel\":{2},\"token\":{3}}}",
                JsonStr(cred.Origin),
                JsonStr(cred.DeviceId),
                JsonStr(cred.DeviceLabel),
                JsonStr(cred.Token));
            byte[] plain = Encoding.UTF8.GetBytes(json);
            byte[] protectedBytes = ProtectedData.Protect(plain, DpapiEntropy, DataProtectionScope.CurrentUser);

            string credPath = GetCredentialPath(stateDir);
            string tmpPath = credPath + ".tmp-" + Guid.NewGuid().ToString("N");
            try
            {
                using (FileStream fs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.Write(protectedBytes, 0, protectedBytes.Length);
                    fs.Flush();
                }
                ApplyOwnerOnlyAcl(tmpPath, false);
                if (File.Exists(credPath))
                {
                    File.Replace(tmpPath, credPath, null);
                }
                else
                {
                    File.Move(tmpPath, credPath);
                }
                ApplyOwnerOnlyAcl(credPath, false);
            }
            finally
            {
                Array.Clear(plain, 0, plain.Length);
                if (File.Exists(tmpPath))
                {
                    try { File.Delete(tmpPath); } catch { }
                }
            }
        }

        static StoredCredential LoadCredentialDpapi(string stateDir)
        {
            string credPath = GetCredentialPath(stateDir);
            if (!File.Exists(credPath)) return null;
            FileAttributes attrs = File.GetAttributes(credPath);
            if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
                throw new InvalidOperationException("Credential file must be a regular non-reparse file.");

            byte[] protectedBytes = File.ReadAllBytes(credPath);
            byte[] plain = ProtectedData.Unprotect(protectedBytes, DpapiEntropy, DataProtectionScope.CurrentUser);
            try
            {
                string json = Encoding.UTF8.GetString(plain);
                Dictionary<string, object> obj = TryParseJsonObject(json);
                if (obj == null) return null;
                string origin = GetStr(obj, "origin");
                string deviceId = GetStr(obj, "deviceId");
                string deviceLabel = GetStr(obj, "deviceLabel");
                string token = GetStr(obj, "token");
                if (string.IsNullOrEmpty(origin) || string.IsNullOrEmpty(deviceId) || string.IsNullOrEmpty(token))
                    return null;
                return new StoredCredential
                {
                    Origin = origin,
                    DeviceId = deviceId,
                    DeviceLabel = deviceLabel ?? "Office Windows PC",
                    Token = token
                };
            }
            finally
            {
                Array.Clear(plain, 0, plain.Length);
            }
        }

        static bool ValidateWorkerBinary(string workerPath, string expectedSha256Hex, out string reason)
        {
            reason = null;
            if (string.IsNullOrEmpty(workerPath))
            {
                reason = "WORKER_PATH_MISSING";
                return false;
            }
            string trimmed = workerPath.Trim();
            if (trimmed.StartsWith(@"\\") || trimmed.StartsWith("//") || !DriveAbsExeRe.IsMatch(trimmed))
            {
                reason = "WORKER_PATH_INVALID";
                return false;
            }
            if (!File.Exists(trimmed))
            {
                reason = "WORKER_FILE_NOT_FOUND";
                return false;
            }
            try
            {
                FileAttributes attrs = File.GetAttributes(trimmed);
                if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
                {
                    reason = "WORKER_IS_REPARSE_POINT";
                    return false;
                }
            }
            catch
            {
                reason = "WORKER_ATTR_CHECK_FAILED";
                return false;
            }

            if (string.IsNullOrEmpty(expectedSha256Hex) || !Hex64Re.IsMatch(expectedSha256Hex.Trim()))
            {
                reason = "WORKER_SHA256_REQUIRED";
                return false;
            }
            byte[] expected = HexToBytes(expectedSha256Hex.Trim());
            byte[] actual;
            try
            {
                actual = ComputeFileSha256Bytes(trimmed);
            }
            catch
            {
                reason = "WORKER_HASH_READ_FAILED";
                return false;
            }
            if (!ConstantTimeEquals(actual, expected))
            {
                reason = "WORKER_SHA256_MISMATCH";
                return false;
            }
            return true;
        }

        static bool ValidateServerCertificate(object sender, X509Certificate certificate, X509Chain chain, SslPolicyErrors sslPolicyErrors)
        {
            if (PinnedCertSha256 == null)
            {
                return sslPolicyErrors == SslPolicyErrors.None;
            }
            if (certificate != null)
            {
                using (SHA256 sha = SHA256.Create())
                {
                    byte[] leafHash = sha.ComputeHash(certificate.GetRawCertData());
                    if (ConstantTimeEquals(leafHash, PinnedCertSha256)) return true;
                }
            }
            if (chain != null && chain.ChainElements != null)
            {
                using (SHA256 sha = SHA256.Create())
                {
                    for (int i = 0; i < chain.ChainElements.Count; i++)
                    {
                        X509Certificate2 elemCert = chain.ChainElements[i].Certificate;
                        if (elemCert == null) continue;
                        byte[] elemHash = sha.ComputeHash(elemCert.GetRawCertData());
                        if (ConstantTimeEquals(elemHash, PinnedCertSha256)) return true;
                    }
                }
            }
            return false;
        }

        static byte[] ReadResponseBounded(Stream stream)
        {
            if (stream == null) return new byte[0];
            using (MemoryStream ms = new MemoryStream())
            {
                byte[] buf = new byte[8192];
                int total = 0;
                int n;
                while ((n = stream.Read(buf, 0, buf.Length)) > 0)
                {
                    total += n;
                    if (total > MaxResponseBytes) throw new IOException("Server response exceeded size limit.");
                    ms.Write(buf, 0, n);
                }
                return ms.ToArray();
            }
        }

        static HttpResult SendRequest(
            string origin,
            string pathAndQuery,
            string bearerToken,
            string contentType,
            byte[] bodyBytes,
            Dictionary<string, string> extraHeaders,
            int timeoutMs)
        {
            string url = origin + pathAndQuery;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.AllowAutoRedirect = false;
            req.CookieContainer = null;
            req.KeepAlive = false;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.ContentType = contentType;
            req.Headers.Add(ProtocolHeader, ProtocolVersion.ToString(CultureInfo.InvariantCulture));
            if (!string.IsNullOrEmpty(bearerToken))
            {
                req.Headers.Add("Authorization", "Bearer " + bearerToken);
            }
            if (extraHeaders != null)
            {
                foreach (KeyValuePair<string, string> kv in extraHeaders)
                {
                    req.Headers.Add(kv.Key, kv.Value);
                }
            }

            try
            {
                byte[] payload = bodyBytes ?? new byte[0];
                req.ContentLength = payload.Length;
                if (payload.Length > 0)
                {
                    using (Stream reqStream = req.GetRequestStream())
                    {
                        reqStream.Write(payload, 0, payload.Length);
                    }
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    byte[] respBytes = ReadResponseBounded(resp.GetResponseStream());
                    return new HttpResult
                    {
                        StatusCode = (int)resp.StatusCode,
                        Body = Encoding.UTF8.GetString(respBytes)
                    };
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                if (errResp != null)
                {
                    try
                    {
                        byte[] errBytes = ReadResponseBounded(errResp.GetResponseStream());
                        return new HttpResult
                        {
                            StatusCode = (int)errResp.StatusCode,
                            Body = Encoding.UTF8.GetString(errBytes)
                        };
                    }
                    finally
                    {
                        errResp.Close();
                    }
                }
                return new HttpResult
                {
                    StatusCode = 0,
                    Body = "",
                    NetworkError = true,
                    ErrorMessage = wex.Message
                };
            }
            catch (Exception ex)
            {
                return new HttpResult
                {
                    StatusCode = 0,
                    Body = "",
                    NetworkError = true,
                    ErrorMessage = ex.Message
                };
            }
        }

        static HttpResult SendFileRequest(
            string origin,
            string pathAndQuery,
            string bearerToken,
            string contentType,
            string filePath,
            long fileLength,
            Dictionary<string, string> extraHeaders,
            int timeoutMs)
        {
            string url = origin + pathAndQuery;
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.AllowAutoRedirect = false;
            req.CookieContainer = null;
            req.KeepAlive = false;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.ContentType = contentType;
            req.Headers.Add(ProtocolHeader, ProtocolVersion.ToString(CultureInfo.InvariantCulture));
            if (!string.IsNullOrEmpty(bearerToken))
            {
                req.Headers.Add("Authorization", "Bearer " + bearerToken);
            }
            if (extraHeaders != null)
            {
                foreach (KeyValuePair<string, string> kv in extraHeaders)
                {
                    req.Headers.Add(kv.Key, kv.Value);
                }
            }

            try
            {
                req.ContentLength = fileLength;
                byte[] buffer = new byte[65536];
                using (FileStream fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 65536))
                using (Stream reqStream = req.GetRequestStream())
                {
                    long totalSent = 0L;
                    int read;
                    while ((read = fs.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        totalSent += read;
                        if (totalSent > fileLength)
                            throw new IOException("Page file grew during upload.");
                        reqStream.Write(buffer, 0, read);
                    }
                    if (totalSent != fileLength)
                        throw new IOException("Page file shrank during upload.");
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    byte[] respBytes = ReadResponseBounded(resp.GetResponseStream());
                    return new HttpResult
                    {
                        StatusCode = (int)resp.StatusCode,
                        Body = Encoding.UTF8.GetString(respBytes)
                    };
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                if (errResp != null)
                {
                    try
                    {
                        byte[] errBytes = ReadResponseBounded(errResp.GetResponseStream());
                        return new HttpResult
                        {
                            StatusCode = (int)errResp.StatusCode,
                            Body = Encoding.UTF8.GetString(errBytes)
                        };
                    }
                    finally
                    {
                        errResp.Close();
                    }
                }
                return new HttpResult
                {
                    StatusCode = 0,
                    Body = "",
                    NetworkError = true,
                    ErrorMessage = wex.Message
                };
            }
            catch (Exception ex)
            {
                return new HttpResult
                {
                    StatusCode = 0,
                    Body = "",
                    NetworkError = true,
                    ErrorMessage = ex.Message
                };
            }
        }

        static HttpResult PostJson(string origin, string path, string bearerToken, string jsonBody, int timeoutMs)
        {
            return SendRequest(
                origin,
                path,
                bearerToken,
                "application/json; charset=utf-8",
                Encoding.UTF8.GetBytes(jsonBody ?? "{}"),
                null,
                timeoutMs);
        }

        static void KillProcessTreeExact(Process proc)
        {
            if (proc == null) return;
            int pid = 0;
            try { pid = proc.Id; } catch { }
            try
            {
                if (!proc.HasExited) proc.Kill();
            }
            catch { }
            if (pid > 0)
            {
                try
                {
                    ProcessStartInfo tk = new ProcessStartInfo("taskkill.exe", "/PID " + pid.ToString(CultureInfo.InvariantCulture) + " /T /F");
                    tk.UseShellExecute = false;
                    tk.CreateNoWindow = true;
                    tk.RedirectStandardOutput = true;
                    tk.RedirectStandardError = true;
                    using (Process killer = Process.Start(tk))
                    {
                        if (killer != null) killer.WaitForExit(3000);
                    }
                }
                catch { }
            }
        }

        internal static string RunWorkerWithWatchdog(string workerPath, string workerSha256, string arguments, int timeoutSec, out int exitCode, out bool timedOut, Func<bool> renewLease = null, Func<bool> leaseLive = null)
        {
            exitCode = -1;
            timedOut = false;
            string reason;
            if (!ValidateWorkerBinary(workerPath, workerSha256, out reason))
            {
                throw new InvalidOperationException("Worker validation failed: " + reason);
            }

            ProcessStartInfo psi = new ProcessStartInfo(workerPath, arguments);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.WorkingDirectory = Path.GetTempPath();

            // Rebuild minimal OS-only environment (zero device token or Diwan secrets).
            Dictionary<string, string> saved = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                string k = entry.Key as string;
                string v = entry.Value as string;
                if (k != null && v != null && AllowedWorkerEnvKeys.Contains(k))
                {
                    saved[k] = v;
                }
            }
            psi.EnvironmentVariables.Clear();
            foreach (KeyValuePair<string, string> kv in saved)
            {
                psi.EnvironmentVariables[kv.Key] = kv.Value;
            }

            StringBuilder stdout = new StringBuilder();
            object stdoutLock = new object();
            bool overflow = false;
            int killIssued = 0;

            using (Process proc = new Process())
            {
                proc.StartInfo = psi;
                proc.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                {
                    if (e.Data == null) return;
                    bool shouldKillNow = false;
                    lock (stdoutLock)
                    {
                        if (overflow) return;
                        if (stdout.Length + e.Data.Length + 2 > MaxStdoutBytes)
                        {
                            overflow = true;
                            shouldKillNow = true;
                        }
                        else
                        {
                            stdout.AppendLine(e.Data);
                        }
                    }
                    if (shouldKillNow && Interlocked.Exchange(ref killIssued, 1) == 0)
                    {
                        KillProcessTreeExact(proc);
                    }
                };
                proc.ErrorDataReceived += delegate { };
                if (!proc.Start()) throw new InvalidOperationException("Failed to start TWAIN worker.");
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();

                int waitMs = Math.Max(5000, (timeoutSec + 5) * 1000);
                bool exited = false;
                try
                {
                    // Keep a single bounded wait loop. No timer may renew a finished batch.
                    Stopwatch elapsed = Stopwatch.StartNew();
                    Stopwatch sinceRenewal = Stopwatch.StartNew();
                    while (elapsed.ElapsedMilliseconds < waitMs)
                    {
                        int remaining = Math.Max(1, waitMs - (int)elapsed.ElapsedMilliseconds);
                        if (proc.WaitForExit(renewLease == null ? remaining : Math.Min(1000, remaining)))
                        {
                            exited = true;
                            break;
                        }
                        if (leaseLive != null && !leaseLive()) break;
                        if (renewLease != null && sinceRenewal.ElapsedMilliseconds >= 20000)
                        {
                            // Leave room for the bounded HTTP request inside the watchdog.
                            if (waitMs - elapsed.ElapsedMilliseconds <= 15000) continue;
                            if (!renewLease()) break;
                            sinceRenewal.Restart();
                        }
                    }
                }
                finally
                {
                    if (!exited && Interlocked.Exchange(ref killIssued, 1) == 0)
                    {
                        KillProcessTreeExact(proc);
                    }
                }
                bool didOverflow;
                lock (stdoutLock)
                {
                    didOverflow = overflow;
                }
                if (!exited || didOverflow)
                {
                    timedOut = !didOverflow;
                    if (Interlocked.Exchange(ref killIssued, 1) == 0)
                    {
                        KillProcessTreeExact(proc);
                    }
                    try { proc.WaitForExit(2000); } catch { }
                }
                else
                {
                    // Ensure async OutputDataReceived handlers flush.
                    proc.WaitForExit();
                    exitCode = proc.ExitCode;
                }
            }

            lock (stdoutLock)
            {
                return stdout.ToString();
            }
        }

        static bool ShowLocalConsentDialog(ClaimedJob job)
        {
            using (Form dialog = new Form())
            {
                dialog.Text = "ديوان — طلب مسح ضوئي";
                dialog.RightToLeft = RightToLeft.Yes;
                dialog.RightToLeftLayout = true;
                dialog.FormBorderStyle = FormBorderStyle.FixedDialog;
                dialog.MaximizeBox = false;
                dialog.MinimizeBox = false;
                dialog.StartPosition = FormStartPosition.CenterScreen;
                dialog.TopMost = true;
                dialog.ClientSize = new Size(440, 220);

                string summary = string.IsNullOrEmpty(job.ConsentSummaryAr)
                    ? "يوجد طلب مسح ضوئي وارد من ديوان."
                    : job.ConsentSummaryAr;
                string detail = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0}\r\n\r\nالمصدر: {1}\r\nعدد الصفحات الأقصى: {2}\r\nالدقة: {3} DPI\r\nالنمط: {4}\r\nالمقاس: {5}",
                    summary,
                    job.Source == "ADF" ? "المُغذّي التلقائي (ADF)" : "الزجاج المسطح (Flatbed)",
                    job.MaxPages,
                    job.Dpi,
                    job.ColorMode,
                    job.PaperSize);

                Label lbl = new Label();
                lbl.Text = detail;
                lbl.Location = new Point(20, 16);
                lbl.Size = new Size(400, 130);
                lbl.Font = new Font("Segoe UI", 9.5f);
                dialog.Controls.Add(lbl);

                Button btnAllow = new Button();
                btnAllow.Text = "السماح بالمسح";
                btnAllow.DialogResult = DialogResult.OK;
                btnAllow.Location = new Point(230, 164);
                btnAllow.Size = new Size(190, 36);
                dialog.Controls.Add(btnAllow);

                Button btnCancel = new Button();
                btnCancel.Text = "إلغاء";
                btnCancel.DialogResult = DialogResult.Cancel;
                btnCancel.Location = new Point(20, 164);
                btnCancel.Size = new Size(190, 36);
                dialog.Controls.Add(btnCancel);

                dialog.CancelButton = btnCancel;
                dialog.ActiveControl = btnCancel;
                dialog.Shown += delegate
                {
                    dialog.Activate();
                    dialog.BringToFront();
                };
                using (var timer = new System.Windows.Forms.Timer { Interval = 500 })
                {
                    timer.Tick += delegate
                    {
                        if (StopRequested || !LeaseIsLive(job)) dialog.DialogResult = DialogResult.Cancel;
                    };
                    timer.Start();
                    return dialog.ShowDialog() == DialogResult.OK;
                }
            }
        }
        static void DeleteDirWithRetries(string dirPath)
        {
            if (string.IsNullOrEmpty(dirPath) || !Directory.Exists(dirPath)) return;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    Directory.Delete(dirPath, true);
                    return;
                }
                catch
                {
                    Thread.Sleep(100);
                }
            }
            EmitEvent("{\"event\":\"TEMP_CLEANUP_WARNING\"}");
        }

        static bool IsSafeJobId(string id)
        {
            if (string.IsNullOrEmpty(id) || id.Length > 128) return false;
            return Regex.IsMatch(id, "^[A-Za-z0-9_-]+$");
        }

        static string ProbeWorkerStatus(HelperConfig cfg, out bool driverAvailable, out bool online, out string workerReason, Func<bool> keepAlive = null)
        {
            driverAvailable = false;
            online = false;
            workerReason = null;
            if (!string.IsNullOrEmpty(cfg.TestSyntheticDir))
            {
                bool exists = Directory.Exists(cfg.TestSyntheticDir);
                driverAvailable = exists;
                online = exists;
                workerReason = exists ? null : "SYNTHETIC_DIR_MISSING";
                return exists ? "SYNTHETIC_READY" : "SYNTHETIC_DIR_MISSING";
            }
            if (!ValidateWorkerBinary(cfg.WorkerPath, cfg.WorkerSha256, out workerReason))
            {
                return workerReason;
            }
            try
            {
                int exitCode;
                bool timedOut;
                string stdout = RunWorkerWithWatchdog(
                    cfg.WorkerPath,
                    cfg.WorkerSha256,
                    "--mode probe --match \"SP 3500SF\" --timeout-sec " + WorkerProbeTimeoutSec.ToString(CultureInfo.InvariantCulture),
                    WorkerProbeTimeoutSec,
                    out exitCode,
                    out timedOut,
                    keepAlive);
                if (timedOut) { workerReason = "PROBE_TIMEOUT"; return "PROBE_TIMEOUT"; }
                string line = ParseLastJsonLine(stdout);
                Dictionary<string, object> obj = TryParseJsonObject(line);
                if (obj == null) { workerReason = "PROBE_INVALID_JSON"; return "PROBE_INVALID_JSON"; }
                driverAvailable = GetBool(obj, "driverAvailable", false);
                online = GetBool(obj, "ok", false) && GetBool(obj, "online", false) && driverAvailable;
                workerReason = GetStr(obj, "errorCode");
                return online ? "OK" : (workerReason ?? "OFFLINE");
            }
            catch (Exception ex)
            {
                workerReason = ex.Message;
                return "PROBE_ERROR";
            }
        }

        static List<CapturedPage> ReadSyntheticPages(string syntheticDir, int maxPages)
        {
            List<CapturedPage> pages = new List<CapturedPage>();
            if (!Directory.Exists(syntheticDir))
                throw new DirectoryNotFoundException("Synthetic test directory not found.");

            string[] files = Directory.GetFiles(syntheticDir);
            Array.Sort(files, StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < files.Length && pages.Count < maxPages; i++)
            {
                string fp = files[i];
                FileAttributes attrs = File.GetAttributes(fp);
                if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
                    continue;
                string ext = Path.GetExtension(fp).ToLowerInvariant();
                string mime = ext == ".png" ? "image/png" : ((ext == ".jpg" || ext == ".jpeg") ? "image/jpeg" : null);
                if (mime == null) continue;
                FileInfo fi = new FileInfo(fp);
                if (!fi.Exists || fi.Length <= 0L || fi.Length > MaxPageBytes)
                    throw new InvalidOperationException("Synthetic test page size invalid.");
                string sha = ComputeFileSha256Hex(fp);
                pages.Add(new CapturedPage
                {
                    FilePath = fp,
                    MimeType = mime,
                    ByteLength = fi.Length,
                    Sha256 = sha
                });
            }
            return pages;
        }

        internal static int ComputeCaptureTimeoutSec(string source, int maxPages, int explicitTimeoutSec)
        {
            if (explicitTimeoutSec > 0) return explicitTimeoutSec;
            if (source != "ADF" || maxPages <= 1) return DefaultWorkerTimeoutSec;
            if (maxPages < LargeAdfMinPages) return 135;
            return Math.Min(MaxCaptureTimeoutSec, Math.Max(135, maxPages * LargeAdfPerPageTimeoutSec));
        }

        static List<CapturedPage> CaptureWithWorker(HelperConfig cfg, ClaimedJob job, Func<bool> renewLease, out string workerTempDir, out string faultCode, out string messageAr)
        {
            workerTempDir = null;
            faultCode = null;
            messageAr = null;
            string reason;
            if (!ValidateWorkerBinary(cfg.WorkerPath, cfg.WorkerSha256, out reason))
            {
                faultCode = "MISSING_DRIVER";
                messageAr = "أداة المسح الضوئي غير متاحة أو بصمتها لا تطابق القيمة المعتمدة.";
                return null;
            }

            if (job.RemainingByteBudget.HasValue && job.RemainingByteBudget.Value <= 0L)
            {
                faultCode = "OVERSIZED_PAGE";
                messageAr = "لا توجد مساحة متبقية في المستند لإضافة صفحات جديدة ضمن الحد الأقصى (25 ميجابايت).";
                return null;
            }

            string tempDir = Path.Combine(Path.GetTempPath(), "diwan-helper-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            workerTempDir = tempDir;
            ApplyOwnerOnlyAcl(tempDir, true);

            string workerSource = job.Source == "ADF" ? "adf" : "flatbed";
            int timeoutSec = ComputeCaptureTimeoutSec(job.Source, job.MaxPages, cfg.CaptureTimeoutSec);
            string workerColor = job.ColorMode == "COLOR" ? "color" : (job.ColorMode == "MONOCHROME" ? "bw" : "gray");
            long workerBudget = job.RemainingByteBudget.HasValue
                ? Math.Min(job.RemainingByteBudget.Value, 25600000L)
                : Math.Max(1048576L, 26214400L - (2048L + (long)job.MaxPages * 1024L));
            if (workerBudget < 1048576L) workerBudget = 1048576L;
            if (workerBudget > 26214400L) workerBudget = 26214400L;

            string args = string.Format(
                CultureInfo.InvariantCulture,
                "--mode capture --match \"SP 3500SF\" --source {0} --dpi {1} --color {2} --format auto --max-pages {3} --max-total-bytes {4} --timeout-sec {5} --show-ui false --out-dir \"{6}\"",
                workerSource,
                job.Dpi,
                workerColor,
                job.MaxPages,
                workerBudget,
                timeoutSec,
                tempDir);

            int exitCode;
            bool timedOut;
            string stdout = RunWorkerWithWatchdog(cfg.WorkerPath, cfg.WorkerSha256, args, timeoutSec,
                out exitCode, out timedOut, renewLease, () => !StopRequested && LeaseIsLive(job));
            if (timedOut || exitCode == 124)
            {
                faultCode = "DEVICE_OFFLINE";
                messageAr = job.Source == "ADF"
                    ? "انتهت مهلة المسح من المُغذّي التلقائي (ADF). تأكد من وضع الأوراق ثم أعد المحاولة."
                    : "انتهت مهلة المسح الضوئي. تأكد من اتصال الجهاز ثم أعد المحاولة.";
                return null;
            }

            Dictionary<string, object> summary = TryParseJsonObject(ParseLastJsonLine(stdout));
            if (summary == null || !GetBool(summary, "ok", false) || exitCode != 0)
            {
                string wc = GetStr(summary, "errorCode");
                if (wc == "MISSING_DRIVER" || exitCode == 3) faultCode = "MISSING_DRIVER";
                else if (wc == "CANCELLED" || exitCode == 8) faultCode = "CANCELLED";
                else faultCode = "DEVICE_OFFLINE";
                messageAr = "تعذر إتمام عملية المسح من جهاز Ricoh Aficio SP 3500SF.";
                return null;
            }

            List<object> rawPages = GetArr(summary, "pages");
            if (rawPages == null || rawPages.Count == 0)
            {
                faultCode = "DEVICE_OFFLINE";
                messageAr = "لم يتم التقاط أي صفحة من الماسح الضوئي.";
                return null;
            }

            string fullTemp = Path.GetFullPath(tempDir).TrimEnd('\\') + "\\";
            List<CapturedPage> pages = new List<CapturedPage>();
            for (int i = 0; i < rawPages.Count && i < job.MaxPages; i++)
            {
                Dictionary<string, object> entry = rawPages[i] as Dictionary<string, object>;
                if (entry == null) { faultCode = "CORRUPT_PAGE_BYTES"; return null; }
                string p = GetStr(entry, "path");
                string mime = GetStr(entry, "mimeType");
                string expectedSha = GetStr(entry, "sha256");
                if (string.IsNullOrEmpty(p) || (mime != "image/png" && mime != "image/jpeg") || string.IsNullOrEmpty(expectedSha))
                {
                    faultCode = "CORRUPT_PAGE_BYTES";
                    return null;
                }
                string fullPage = Path.GetFullPath(p);
                if (!fullPage.StartsWith(fullTemp, StringComparison.OrdinalIgnoreCase))
                {
                    faultCode = "CORRUPT_PAGE_BYTES";
                    return null;
                }
                FileAttributes attrs = File.GetAttributes(fullPage);
                if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
                {
                    faultCode = "CORRUPT_PAGE_BYTES";
                    return null;
                }
                FileInfo fi = new FileInfo(fullPage);
                if (!fi.Exists || fi.Length <= 0L || fi.Length > MaxPageBytes)
                {
                    faultCode = "OVERSIZED_PAGE";
                    return null;
                }
                string actualSha = ComputeFileSha256Hex(fullPage);
                if (!string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
                {
                    faultCode = "CORRUPT_PAGE_BYTES";
                    return null;
                }
                pages.Add(new CapturedPage { FilePath = fullPage, MimeType = mime, ByteLength = fi.Length, Sha256 = actualSha });
            }
            return pages;
        }

        static HttpResult ReportProgress(
            string origin,
            string token,
            ClaimedJob job,
            string eventName,
            int capturedCount,
            int expectedCount,
            string faultCode,
            string messageAr)
        {
            string body = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"batchId\":{0},\"leaseId\":{1},\"event\":{2},\"capturedCount\":{3},\"expectedCount\":{4},\"faultCode\":{5},\"messageAr\":{6}}}",
                JsonStr(job.BatchId),
                JsonStr(job.LeaseId),
                JsonStr(eventName),
                capturedCount,
                expectedCount,
                JsonStr(faultCode),
                JsonStr(messageAr));
            return PostJson(origin, "/api/documents/scanner/helper/jobs/" + Uri.EscapeDataString(job.JobId) + "/progress", token, body, 15000);
        }
        static bool LeaseIsLive(ClaimedJob job)
        {
            DateTimeOffset expires;
            return DateTimeOffset.TryParse(job.LeaseExpiresAt, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal, out expires) && expires > DateTimeOffset.UtcNow;
        }

        // Only the server can authorize capture or confirm the final transition.
        // Return the daemon's exit code, including its existing 401 stop convention.
        static int ConfirmProgress(string origin, string token, ClaimedJob job, string action, int count, int total)
        {
            HttpResult reply = ReportProgress(origin, token, job, action, count, total, null, null);
            if (reply.StatusCode == 401)
            {
                EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}");
                return 4;
            }
            var root = !reply.NetworkError && reply.StatusCode == 200 ? TryParseJsonObject(reply.Body) : null;
            var data = GetObj(root, "data");
            bool final = action == "COMPLETED";
            if (GetBool(root, "ok", false) && GetStr(data, "jobId") == job.JobId &&
                GetStr(data, "batchId") == job.BatchId &&
                GetStr(data, "state") == (final ? "READY_FOR_REVIEW" : "CAPTURING"))
            {
                if (final) return 0;
                job.LeaseExpiresAt = GetStr(data, "leaseExpiresAt");
                if (LeaseIsLive(job)) return 0;
            }
            EmitEvent("{\"event\":\"PROGRESS_UNCONFIRMED\",\"action\":" + JsonStr(action) +
                ",\"status\":" + reply.StatusCode.ToString(CultureInfo.InvariantCulture) + "}");
            return 2;
        }

        static int RunPairMode(HelperConfig cfg)
        {
            string validOrigin = ValidateOrigin(cfg.Origin, cfg.AllowLoopbackHttp);
            if (validOrigin == null)
            {
                EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_ORIGIN\"}");
                return 64;
            }
            string rawCode = cfg.PairingCode;
            if (string.IsNullOrEmpty(rawCode))
            {
                rawCode = Console.ReadLine();
            }
            string normalizedCode = (rawCode ?? "").Replace("-", "").Replace(" ", "").Replace("\t", "").Trim().ToUpperInvariant();
            if (normalizedCode.Length != 12)
            {
                EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_PAIRING_CODE\"}");
                return 64;
            }

            string claimBody = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"pairingCode\":{0},\"deviceLabel\":{1},\"helperVersion\":{2},\"protocolVersion\":{3},\"workerSha256\":{4}}}",
                JsonStr(normalizedCode),
                JsonStr(cfg.DeviceLabel),
                JsonStr(HelperVersion),
                ProtocolVersion,
                JsonStr(string.IsNullOrEmpty(cfg.WorkerSha256) ? null : cfg.WorkerSha256.Trim().ToLowerInvariant()));

            HttpResult claimRes = PostJson(validOrigin, "/api/documents/scanner/helper/pair/claim", null, claimBody, 15000);
            if (claimRes.NetworkError || claimRes.StatusCode < 200 || claimRes.StatusCode >= 300)
            {
                EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"PAIR_CLAIM_FAILED\",\"status\":{0}}}", claimRes.StatusCode));
                return 2;
            }

            Dictionary<string, object> claimRoot = TryParseJsonObject(claimRes.Body);
            Dictionary<string, object> claimData = GetObj(claimRoot, "data") ?? claimRoot;
            string challengeId = GetStr(claimData, "challengeId");
            string claimSecret = GetStr(claimData, "claimSecret");
            string confirmationCode = GetStr(claimData, "confirmationCode");
            string expiresAt = GetStr(claimData, "expiresAt");
            if (string.IsNullOrEmpty(challengeId) || string.IsNullOrEmpty(claimSecret) || string.IsNullOrEmpty(confirmationCode))
            {
                EmitEvent("{\"event\":\"PAIR_CLAIM_INVALID_RESPONSE\"}");
                return 2;
            }

            // Never print claimSecret or pairingCode; display confirmationCode for visual match in Diwan.
            EmitEvent(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"event\":\"PAIRING_CLAIMED\",\"confirmationCode\":{0},\"expiresAt\":{1}}}",
                JsonStr(confirmationCode),
                JsonStr(expiresAt)));

            string completeBody = string.Format(
                CultureInfo.InvariantCulture,
                "{{\"challengeId\":{0},\"claimSecret\":{1}}}",
                JsonStr(challengeId),
                JsonStr(claimSecret));

            DateTime deadlineUtc = DateTime.UtcNow.AddMinutes(6);
            DateTime parsedExpiry;
            if (!string.IsNullOrEmpty(expiresAt) && DateTime.TryParse(expiresAt, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsedExpiry))
            {
                deadlineUtc = parsedExpiry.AddSeconds(10);
            }

            while (!StopRequested && DateTime.UtcNow < deadlineUtc)
            {
                HttpResult compRes = PostJson(validOrigin, "/api/documents/scanner/helper/pair/complete", null, completeBody, 15000);
                if (compRes.StatusCode == 202)
                {
                    Thread.Sleep(2000);
                    continue;
                }
                if (compRes.StatusCode == 200)
                {
                    Dictionary<string, object> compRoot = TryParseJsonObject(compRes.Body);
                    Dictionary<string, object> compData = GetObj(compRoot, "data") ?? compRoot;
                    string deviceId = GetStr(compData, "deviceId");
                    string deviceToken = GetStr(compData, "deviceToken");
                    string rawRespOrigin = GetStr(compData, "origin");
                    string respLabel = GetStr(compData, "deviceLabel") ?? cfg.DeviceLabel;
                    if (string.IsNullOrEmpty(deviceId) || string.IsNullOrEmpty(deviceToken))
                    {
                        EmitEvent("{\"event\":\"PAIR_COMPLETE_INVALID_RESPONSE\"}");
                        return 3;
                    }
                    string validatedRespOrigin = string.IsNullOrEmpty(rawRespOrigin)
                        ? null
                        : ValidateOrigin(rawRespOrigin, cfg.AllowLoopbackHttp);
                    if (validatedRespOrigin == null || !string.Equals(validatedRespOrigin, validOrigin, StringComparison.OrdinalIgnoreCase))
                    {
                        EmitEvent("{\"event\":\"PAIR_ORIGIN_MISMATCH\"}");
                        return 3;
                    }
                    SaveCredentialDpapi(cfg.StateDir, new StoredCredential
                    {
                        Origin = validatedRespOrigin,
                        DeviceId = deviceId,
                        DeviceLabel = respLabel,
                        Token = deviceToken
                    });
                    EmitEvent(string.Format(
                        CultureInfo.InvariantCulture,
                        "{{\"event\":\"PAIRED\",\"deviceId\":{0},\"origin\":{1}}}",
                        JsonStr(deviceId),
                        JsonStr(validatedRespOrigin)));
                    return 0;
                }
                if (compRes.StatusCode == 403 || compRes.StatusCode == 409 || compRes.StatusCode == 410)
                {
                    EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"PAIR_REJECTED\",\"status\":{0}}}", compRes.StatusCode));
                    return 3;
                }
                Thread.Sleep(2000);
            }

            EmitEvent("{\"event\":\"PAIR_EXPIRED\"}");
            return 3;
        }

        static int RunDaemonMode(HelperConfig cfg)
        {
            return RunDaemonModeCore(cfg, null, HardwareProbeIntervalSec);
        }

        // Test-only seam mirroring RunWorkerWithWatchdog; shipped Main always passes null and HardwareProbeIntervalSec.
        internal static int RunDaemonModeCore(HelperConfig cfg, Func<ClaimedJob, bool> consentPrompt, int hardwareProbeIntervalSec)
        {
            StoredCredential cred = LoadCredentialDpapi(cfg.StateDir);
            if (cred == null)
            {
                EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"NOT_PAIRED\"}");
                return 4;
            }
            string validOrigin = ValidateOrigin(string.IsNullOrEmpty(cfg.Origin) ? cred.Origin : cfg.Origin, cfg.AllowLoopbackHttp);
            if (validOrigin == null || !string.Equals(validOrigin, cred.Origin, StringComparison.OrdinalIgnoreCase))
            {
                EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"ORIGIN_MISMATCH\"}");
                return 64;
            }

            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
            {
                e.Cancel = true;
                StopRequested = true;
            };

            int effectiveProbeIntervalSec = hardwareProbeIntervalSec > 0 ? hardwareProbeIntervalSec : HardwareProbeIntervalSec;
            int baseIdleMs = cfg.PollIntervalMs > 0 ? cfg.PollIntervalMs : DefaultPollIdleMs;
            int baseActiveMs = cfg.PollIntervalMs > 0 ? cfg.PollIntervalMs : DefaultPollActiveMs;
            int backoffMs = baseIdleMs;
            int idlePolls = 0;
            bool lastDriverAvailable = false;
            bool lastScannerOnline = false;
            bool hadSuccessfulHeartbeat = false;
            DateTime nextProbeUtc = DateTime.MinValue;
            DateTime nextHeartbeatUtc = DateTime.MinValue;
            string normalizedWorkerSha = string.IsNullOrEmpty(cfg.WorkerSha256) ? null : cfg.WorkerSha256.Trim().ToLowerInvariant();
            Func<bool, bool, HttpResult> sendHeartbeat = delegate(bool hbDriverAvailable, bool hbScannerOnline)
            {
                string body = string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"helperVersion\":{0},\"protocolVersion\":{1},\"scannerOnline\":{2},\"driverAvailable\":{3},\"supportsDuplex\":false,\"maxAdfSheets\":35,\"workerSha256\":{4}}}",
                    JsonStr(HelperVersion),
                    ProtocolVersion,
                    hbScannerOnline ? "true" : "false",
                    hbDriverAvailable ? "true" : "false",
                    JsonStr(normalizedWorkerSha));
                return PostJson(validOrigin, "/api/documents/scanner/helper/heartbeat", cred.Token, body, 15000);
            };

            while (!StopRequested)
            {
                bool driverAvailable;
                bool scannerOnline;
                string workerReason;
                if (DateTime.UtcNow >= nextProbeUtc)
                {
                    if (hadSuccessfulHeartbeat)
                    {
                        // Refresh lastHeartbeatAt before a slow Ricoh TWAIN probe so the 20s keepAlive stays well inside the 35s server TTL.
                        HttpResult preHbRes = sendHeartbeat(lastDriverAvailable, lastScannerOnline);
                        if (preHbRes.StatusCode == 401)
                        {
                            EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}");
                            return 4;
                        }
                    }

                    bool unauthorizedDuringProbe = false;
                    Func<bool> keepAlive = delegate
                    {
                        if (!hadSuccessfulHeartbeat || StopRequested) return true;
                        HttpResult kaRes = sendHeartbeat(lastDriverAvailable, lastScannerOnline);
                        if (kaRes.StatusCode == 401)
                        {
                            unauthorizedDuringProbe = true;
                            return false;
                        }
                        return true;
                    };

                    ProbeWorkerStatus(cfg, out driverAvailable, out scannerOnline, out workerReason, keepAlive);
                    if (unauthorizedDuringProbe)
                    {
                        EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}");
                        return 4;
                    }
                    lastDriverAvailable = driverAvailable;
                    lastScannerOnline = scannerOnline;
                    nextProbeUtc = DateTime.UtcNow.AddSeconds(effectiveProbeIntervalSec);
                    nextHeartbeatUtc = DateTime.MinValue;
                }
                else
                {
                    bool workerValid = !string.IsNullOrEmpty(cfg.TestSyntheticDir) || ValidateWorkerBinary(cfg.WorkerPath, cfg.WorkerSha256, out workerReason);
                    if (!workerValid)
                    {
                        lastDriverAvailable = false;
                        lastScannerOnline = false;
                    }
                    driverAvailable = lastDriverAvailable;
                    scannerOnline = lastScannerOnline;
                }

                if (DateTime.UtcNow >= nextHeartbeatUtc)
                {
                    HttpResult hbRes = sendHeartbeat(driverAvailable, scannerOnline);
                    if (hbRes.StatusCode == 401)
                    {
                        EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}");
                        return 4;
                    }
                    if (!hbRes.NetworkError && hbRes.StatusCode == 200)
                    {
                        hadSuccessfulHeartbeat = true;
                        nextHeartbeatUtc = DateTime.UtcNow.AddSeconds(HeartbeatIntervalSec);
                    }
                }

                string claimBody = string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"helperVersion\":{0},\"protocolVersion\":{1},\"scannerOnline\":{2},\"driverAvailable\":{3}}}",
                    JsonStr(HelperVersion),
                    ProtocolVersion,
                    scannerOnline ? "true" : "false",
                    driverAvailable ? "true" : "false");

                HttpResult claimRes = PostJson(validOrigin, "/api/documents/scanner/helper/jobs/claim", cred.Token, claimBody, 15000);
                if (claimRes.StatusCode == 401)
                {
                    EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}");
                    return 4;
                }
                if (claimRes.NetworkError || claimRes.StatusCode >= 500)
                {
                    EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"POLL_BACKOFF\",\"status\":{0},\"delayMs\":{1}}}", claimRes.StatusCode, backoffMs));
                    if (cfg.Once) return 2;
                    Thread.Sleep(backoffMs);
                    backoffMs = Math.Min(MaxPollBackoffMs, backoffMs * 2);
                    continue;
                }

                backoffMs = baseIdleMs;
                Dictionary<string, object> claimRoot = claimRes.StatusCode == 200 ? TryParseJsonObject(claimRes.Body) : null;
                Dictionary<string, object> jobObj = GetObj(claimRoot, "data");
                if (claimRes.StatusCode == 204 || jobObj == null)
                {
                    idlePolls++;
                    if (cfg.Once) { EmitEvent("{\"event\":\"IDLE_EXIT\"}"); return 0; }
                    if (cfg.MaxIdlePolls > 0 && idlePolls >= cfg.MaxIdlePolls) { EmitEvent("{\"event\":\"MAX_IDLE_EXIT\"}"); return 0; }
                    Thread.Sleep(baseIdleMs);
                    continue;
                }

                idlePolls = 0;
                ClaimedJob job = new ClaimedJob
                {
                    JobId = GetStr(jobObj, "jobId"),
                    BatchId = GetStr(jobObj, "batchId"),
                    LeaseId = GetStr(jobObj, "leaseId"),
                    LeaseExpiresAt = GetStr(jobObj, "leaseExpiresAt"),
                    Source = (GetStr(jobObj, "source") ?? "FLATBED").ToUpperInvariant(),
                    ColorMode = (GetStr(jobObj, "colorMode") ?? "GRAYSCALE").ToUpperInvariant(),
                    Dpi = GetInt(jobObj, "dpi", 300),
                    PaperSize = (GetStr(jobObj, "paperSize") ?? "A4").ToUpperInvariant(),
                    Duplex = GetBool(jobObj, "duplex", false),
                    MaxPages = GetInt(jobObj, "maxPages", 1),
                    ConsentSummaryAr = GetStr(jobObj, "consentSummaryAr"),
                    RemainingByteBudget = (jobObj != null && jobObj.ContainsKey("remainingByteBudget") && jobObj["remainingByteBudget"] is double)
                        ? (long?)GetLong(jobObj, "remainingByteBudget", 0L)
                        : null
                };

                if (!IsSafeJobId(job.JobId) || string.IsNullOrEmpty(job.BatchId) || string.IsNullOrEmpty(job.LeaseId))
                {
                    EmitEvent("{\"event\":\"INVALID_JOB_SKIPPED\"}");
                    if (cfg.Once) return 2;
                    continue;
                }

                if (job.Duplex || job.PaperSize != "A4" || (job.Source != "FLATBED" && job.Source != "ADF") ||
                    (job.Dpi != 150 && job.Dpi != 200 && job.Dpi != 300) ||
                    job.MaxPages < 1 || job.MaxPages > 35 || (job.Source == "FLATBED" && job.MaxPages != 1))
                {
                    ReportProgress(validOrigin, cred.Token, job, "FAILED", 0, job.MaxPages, "UNSUPPORTED_CAPABILITY", "إعدادات المسح غير مدعومة على هذا الجهاز.");
                    if (cfg.Once) return 2;
                    continue;
                }

                if (!LeaseIsLive(job))
                {
                    EmitEvent("{\"event\":\"LEASE_EXPIRED\"}");
                    if (cfg.Once) return 2;
                    Thread.Sleep(baseActiveMs);
                    continue;
                }
                bool consented = !string.IsNullOrEmpty(cfg.TestSyntheticDir)
                    ? string.Equals(cfg.TestConsent, "approve", StringComparison.OrdinalIgnoreCase)
                    : (consentPrompt != null ? consentPrompt(job) : ShowLocalConsentDialog(job));

                if (StopRequested || !LeaseIsLive(job))
                {
                    EmitEvent("{\"event\":\"CAPTURE_ABORTED\"}");
                    if (cfg.Once) return 2;
                    continue;
                }
                if (!consented)
                {
                    ReportProgress(validOrigin, cred.Token, job, "CONSENT_DENIED", 0, job.MaxPages, "CANCELLED", "تم رفض المسح من جهاز المكتب.");
                    EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"CONSENT_DENIED\",\"jobId\":{0}}}", JsonStr(job.JobId)));
                    if (cfg.Once) return 0;
                    Thread.Sleep(baseActiveMs);
                    continue;
                }

                int confirmation = ConfirmProgress(validOrigin, cred.Token, job, "CONSENT_GRANTED", 0, job.MaxPages);
                if (confirmation != 0 || StopRequested)
                {
                    if (confirmation == 4 || cfg.Once) return confirmation == 4 ? 4 : 2;
                    Thread.Sleep(baseActiveMs);
                    continue;
                }
                EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"CONSENT_GRANTED\",\"jobId\":{0}}}", JsonStr(job.JobId)));

                string workerTempDir = null;
                bool uploadFailed = false;
                try
                {
                    List<CapturedPage> pages = null;
                    Func<bool> renewLease = delegate
                    {
                        // TWAIN returns pages together. Never invent a captured page count.
                        confirmation = ConfirmProgress(validOrigin, cred.Token, job, "PROGRESS", 0, job.MaxPages);
                        return confirmation == 0 && !StopRequested;
                    };
                    string faultCode = null;
                    string errorAr = null;
                    try
                    {
                        pages = !string.IsNullOrEmpty(cfg.TestSyntheticDir)
                            ? ReadSyntheticPages(cfg.TestSyntheticDir, job.MaxPages)
                            : CaptureWithWorker(cfg, job, renewLease, out workerTempDir, out faultCode, out errorAr);
                    }
                    catch (Exception ex)
                    {
                        faultCode = "DEVICE_OFFLINE";
                        errorAr = ex.Message;
                    }

                    if (confirmation != 0 || StopRequested || !LeaseIsLive(job))
                    {
                        EmitEvent("{\"event\":\"CAPTURE_ABORTED\"}");
                        if (confirmation == 4 || cfg.Once) return confirmation == 4 ? 4 : 2;
                        Thread.Sleep(baseActiveMs);
                        continue;
                    }
                    if (pages == null || pages.Count == 0)
                    {
                        string effectiveFault = faultCode ?? "DEVICE_OFFLINE";
                        if (effectiveFault == "DEVICE_OFFLINE" || effectiveFault == "MISSING_DRIVER")
                        {
                            lastScannerOnline = false;
                            if (effectiveFault == "MISSING_DRIVER")
                            {
                                lastDriverAvailable = false;
                            }
                            nextProbeUtc = DateTime.MinValue;
                        }
                        ReportProgress(validOrigin, cred.Token, job, "FAILED", 0, job.MaxPages, effectiveFault, errorAr ?? "فشل التقاط الصفحات.");
                        EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"JOB_FAILED\",\"jobId\":{0},\"faultCode\":{1}}}", JsonStr(job.JobId), JsonStr(effectiveFault)));
                        if (cfg.Once) return 2;
                        Thread.Sleep(baseActiveMs);
                        continue;
                    }

                    int uploadedCount = 0;
                    for (int i = 0; i < pages.Count; i++)
                    {
                        CapturedPage pg = pages[i];
                        int seq = i + 1;
                        Dictionary<string, string> headers = new Dictionary<string, string>();
                        headers["X-Diwan-Lease-Id"] = job.LeaseId;
                        headers["X-Diwan-Batch-Id"] = job.BatchId;
                        headers["X-Diwan-Page-Seq"] = seq.ToString(CultureInfo.InvariantCulture);
                        headers["X-Diwan-Idempotency-Key"] = job.BatchId + ":" + seq.ToString(CultureInfo.InvariantCulture) + ":" + pg.Sha256.Substring(0, 16);
                        headers["X-Diwan-Page-Sha256"] = pg.Sha256;

                        HttpResult upRes = SendFileRequest(
                            validOrigin,
                            "/api/documents/scanner/helper/jobs/" + Uri.EscapeDataString(job.JobId) + "/pages",
                            cred.Token,
                            pg.MimeType,
                            pg.FilePath,
                            pg.ByteLength,
                            headers,
                            60000);

                        if (upRes.StatusCode == 401) { EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}"); return 4; }
                        if (upRes.NetworkError || upRes.StatusCode < 200 || upRes.StatusCode >= 300)
                        {
                            uploadFailed = true;
                            string uploadFaultCode = upRes.StatusCode == 413 ? "OVERSIZED_PAGE" : "DISCONNECT_DURING_TRANSFER";
                            string uploadFaultMsgAr = upRes.StatusCode == 413
                                ? "حجم الصفحة يتجاوز الحد الأقصى المسموح به (25 ميجابايت). يرجى تقسيم المستند إلى دفعات أصغر ثم إعادة المحاولة."
                                : "تعذر رفع إحدى الصفحات الممسوحة إلى الخادم.";
                            ReportProgress(validOrigin, cred.Token, job, "FAILED", uploadedCount, pages.Count, uploadFaultCode, uploadFaultMsgAr);
                            EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"UPLOAD_FAILED\",\"jobId\":{0},\"seq\":{1},\"status\":{2},\"faultCode\":{3}}}", JsonStr(job.JobId), seq, upRes.StatusCode, JsonStr(uploadFaultCode)));
                            break;
                        }

                        uploadedCount++;
                        confirmation = ConfirmProgress(validOrigin, cred.Token, job, "PROGRESS", uploadedCount, pages.Count);
                        if (confirmation == 4) return 4;
                        if (confirmation != 0)
                        {
                            uploadFailed = true;
                            break;
                        }
                    }

                    if (!uploadFailed)
                    {
                        // A lost reply is ambiguous. Do not retry the capture or undo a
                        // potentially committed batch. Reconcile from Diwan's job view.
                        confirmation = ConfirmProgress(validOrigin, cred.Token, job, "COMPLETED", uploadedCount, pages.Count);
                        if (confirmation == 4 || (cfg.Once && confirmation != 0)) return confirmation;
                        if (confirmation != 0)
                        {
                            Thread.Sleep(baseActiveMs);
                            continue;
                        }
                        EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"JOB_COMPLETED\",\"jobId\":{0},\"pages\":{1}}}", JsonStr(job.JobId), uploadedCount));
                    }
                }
                finally
                {
                    if (!string.IsNullOrEmpty(workerTempDir))
                    {
                        DeleteDirWithRetries(workerTempDir);
                    }
                }

                if (cfg.Once) return uploadFailed ? 2 : 0;
                Thread.Sleep(baseActiveMs);
            }

            EmitEvent("{\"event\":\"STOPPED\"}");
            return 0;
        }
        static int RunStatusMode(HelperConfig cfg)
        {
            StoredCredential cred = LoadCredentialDpapi(cfg.StateDir);
            string workerReason;
            bool workerOk = !string.IsNullOrEmpty(cfg.WorkerPath) && ValidateWorkerBinary(cfg.WorkerPath, cfg.WorkerSha256, out workerReason);
            EmitEvent(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"event\":\"STATUS\",\"paired\":{0},\"origin\":{1},\"deviceId\":{2},\"deviceLabel\":{3},\"workerConfigured\":{4},\"workerHashValid\":{5}}}",
                cred != null ? "true" : "false",
                JsonStr(cred != null ? cred.Origin : null),
                JsonStr(cred != null ? cred.DeviceId : null),
                JsonStr(cred != null ? cred.DeviceLabel : null),
                !string.IsNullOrEmpty(cfg.WorkerPath) ? "true" : "false",
                workerOk ? "true" : "false"));
            return 0;
        }

        static int RunRotateMode(HelperConfig cfg)
        {
            StoredCredential cred = LoadCredentialDpapi(cfg.StateDir);
            if (cred == null) { EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"NOT_PAIRED\"}"); return 4; }
            string validOrigin = ValidateOrigin(string.IsNullOrEmpty(cfg.Origin) ? cred.Origin : cfg.Origin, cfg.AllowLoopbackHttp);
            if (validOrigin == null || !string.Equals(validOrigin, cred.Origin, StringComparison.OrdinalIgnoreCase))
            {
                EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"ORIGIN_MISMATCH\"}");
                return 64;
            }
            HttpResult res = PostJson(validOrigin, "/api/documents/scanner/helper/rotate", cred.Token, "{}", 15000);
            if (res.StatusCode == 401) { EmitEvent("{\"event\":\"UNAUTHORIZED_STOP\"}"); return 4; }
            if (res.NetworkError || res.StatusCode != 200)
            {
                EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"ROTATE_FAILED\",\"status\":{0}}}", res.StatusCode));
                return 2;
            }
            Dictionary<string, object> root = TryParseJsonObject(res.Body);
            Dictionary<string, object> data = GetObj(root, "data") ?? root;
            string newToken = GetStr(data, "deviceToken");
            string deviceId = GetStr(data, "deviceId") ?? cred.DeviceId;
            if (string.IsNullOrEmpty(newToken))
            {
                EmitEvent("{\"event\":\"ROTATE_INVALID_RESPONSE\"}");
                return 2;
            }
            SaveCredentialDpapi(cfg.StateDir, new StoredCredential
            {
                Origin = cred.Origin,
                DeviceId = deviceId,
                DeviceLabel = cred.DeviceLabel,
                Token = newToken
            });
            EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"ROTATED\",\"deviceId\":{0}}}", JsonStr(deviceId)));
            return 0;
        }

        static int RunUnpairMode(HelperConfig cfg)
        {
            string credPath = GetCredentialPath(cfg.StateDir);
            if (File.Exists(credPath))
            {
                File.Delete(credPath);
            }
            EmitEvent("{\"event\":\"UNPAIRED\"}");
            return 0;
        }

        static int RunDiagnosticsMode(HelperConfig cfg)
        {
            StoredCredential cred = null;
            try { cred = LoadCredentialDpapi(cfg.StateDir); } catch { }
            bool driverAvailable;
            bool scannerOnline;
            string workerReason;
            string probeStatus = ProbeWorkerStatus(cfg, out driverAvailable, out scannerOnline, out workerReason);
            EmitEvent(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"event\":\"DIAGNOSTICS\",\"helperVersion\":{0},\"protocolVersion\":{1},\"processArch\":{2},\"tls12Enabled\":true,\"paired\":{3},\"driverAvailable\":{4},\"scannerOnline\":{5},\"probeStatus\":{6}}}",
                JsonStr(HelperVersion),
                ProtocolVersion,
                JsonStr(IntPtr.Size == 4 ? "x86" : "x64"),
                cred != null ? "true" : "false",
                driverAvailable ? "true" : "false",
                scannerOnline ? "true" : "false",
                JsonStr(probeStatus)));
            return 0;
        }

        [STAThread]
        static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
            ServicePointManager.ServerCertificateValidationCallback = new RemoteCertificateValidationCallback(ValidateServerCertificate);

            HelperConfig cfg = new HelperConfig();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--allow-loopback-http") { cfg.AllowLoopbackHttp = true; continue; }
                if (a == "--once") { cfg.Once = true; continue; }

                if (i + 1 >= args.Length)
                {
                    EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_ARGS\"}");
                    return 64;
                }
                string v = args[++i];
                if (a == "--mode") cfg.Mode = v.Trim().ToLowerInvariant();
                else if (a == "--origin") cfg.Origin = v.Trim();
                else if (a == "--state-dir") cfg.StateDir = v.Trim();
                else if (a == "--worker-path") cfg.WorkerPath = v.Trim();
                else if (a == "--worker-sha256") cfg.WorkerSha256 = v.Trim();
                else if (a == "--device-label") cfg.DeviceLabel = v.Trim();
                else if (a == "--code") cfg.PairingCode = v.Trim();
                else if (a == "--ca-cert-sha256") cfg.CaCertSha256 = v.Trim();
                else if (a == "--test-synthetic-dir") cfg.TestSyntheticDir = v.Trim();
                else if (a == "--test-consent") cfg.TestConsent = v.Trim().ToLowerInvariant();
                else if (a == "--max-idle-polls")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out cfg.MaxIdlePolls) || cfg.MaxIdlePolls < 1)
                    {
                        EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_ARGS\"}");
                        return 64;
                    }
                }
                else if (a == "--poll-interval-ms")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out cfg.PollIntervalMs) || cfg.PollIntervalMs < 250 || cfg.PollIntervalMs > 30000)
                    {
                        EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_ARGS\"}");
                        return 64;
                    }
                }
                else if (a == "--timeout-sec")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out cfg.CaptureTimeoutSec) || cfg.CaptureTimeoutSec < 5 || cfg.CaptureTimeoutSec > MaxCaptureTimeoutSec)
                    {
                        EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_ARGS\"}");
                        return 64;
                    }
                }
                else
                {
                    EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"UNKNOWN_ARG\"}");
                    return 64;
                }
            }

            if (string.IsNullOrEmpty(cfg.StateDir))
            {
                cfg.StateDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DiwanScannerHelper");
            }
            if (!string.IsNullOrEmpty(cfg.CaCertSha256))
            {
                if (!Hex64Re.IsMatch(cfg.CaCertSha256))
                {
                    EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_CA_PIN\"}");
                    return 64;
                }
                PinnedCertSha256 = HexToBytes(cfg.CaCertSha256);
            }

            try
            {
                if (cfg.Mode == "pair") return RunPairMode(cfg);
                if (cfg.Mode == "run") return RunDaemonMode(cfg);
                if (cfg.Mode == "status") return RunStatusMode(cfg);
                if (cfg.Mode == "rotate") return RunRotateMode(cfg);
                if (cfg.Mode == "unpair") return RunUnpairMode(cfg);
                if (cfg.Mode == "diagnostics") return RunDiagnosticsMode(cfg);
                EmitEvent("{\"event\":\"ERROR\",\"errorCode\":\"INVALID_MODE\"}");
                return 64;
            }
            catch (Exception ex)
            {
                EmitEvent(string.Format(CultureInfo.InvariantCulture, "{{\"event\":\"FATAL\",\"error\":{0}}}", JsonStr(ex.Message)));
                return 1;
            }
        }
    }
}
