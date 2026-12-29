using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace DiwanTwainWorker
{
    static class Program
    {
        const string DeviceMutexName = @"Local\DiwanRicohTwainDeviceLock";
        const int MaxAdfSheets = 35;
        const int MaxProbeTimeoutSec = 60;
        const int MaxCaptureTimeoutSec = 420;
        const long DefaultMaxTotalBytes = 25600000L;
        const long MinMaxTotalBytes = 1048576L;
        const long MaxAllowedTotalBytes = 26214400L;

        const uint DG_CONTROL = 0x0001;
        const uint DG_IMAGE = 0x0002;

        const ushort DAT_CAPABILITY = 0x0001;
        const ushort DAT_EVENT = 0x0002;
        const ushort DAT_IDENTITY = 0x0003;
        const ushort DAT_PARENT = 0x0004;
        const ushort DAT_PENDINGXFERS = 0x0005;
        const ushort DAT_STATUS = 0x0008;
        const ushort DAT_USERINTERFACE = 0x0009;
        const ushort DAT_IMAGELAYOUT = 0x0102;
        const ushort DAT_IMAGENATIVEXFER = 0x0104;

        const ushort MSG_GET = 0x0001;
        const ushort MSG_GETCURRENT = 0x0002;
        const ushort MSG_GETFIRST = 0x0004;
        const ushort MSG_GETNEXT = 0x0005;
        const ushort MSG_SET = 0x0006;
        const ushort MSG_RESET = 0x0007;

        const ushort MSG_XFERREADY = 0x0101;
        const ushort MSG_CLOSEDSREQ = 0x0102;
        const ushort MSG_CLOSEDSOK = 0x0103;

        const ushort MSG_OPENDSM = 0x0301;
        const ushort MSG_CLOSEDSM = 0x0302;
        const ushort MSG_OPENDS = 0x0401;
        const ushort MSG_CLOSEDS = 0x0402;
        const ushort MSG_DISABLEDS = 0x0501;
        const ushort MSG_ENABLEDS = 0x0502;
        const ushort MSG_PROCESSEVENT = 0x0601;
        const ushort MSG_ENDXFER = 0x0701;

        const ushort TWRC_SUCCESS = 0;
        const ushort TWRC_FAILURE = 1;
        const ushort TWRC_CHECKSTATUS = 2;
        const ushort TWRC_CANCEL = 3;
        const ushort TWRC_DSEVENT = 4;
        const ushort TWRC_XFERDONE = 6;

        const uint TWLG_USA = 13;
        const ushort TWCY_USA = 1;

        const ushort TWON_ONEVALUE = 5;

        const ushort TWTY_INT16 = 1;
        const ushort TWTY_UINT16 = 4;
        const ushort TWTY_BOOL = 6;
        const ushort TWTY_FIX32 = 7;

        const ushort CAP_XFERCOUNT = 0x0001;
        const ushort ICAP_PIXELTYPE = 0x0101;
        const ushort ICAP_UNITS = 0x0102;
        const ushort ICAP_XFERMECH = 0x0103;
        const ushort CAP_FEEDERENABLED = 0x1002;
        const ushort CAP_DEVICEONLINE = 0x100F;
        const ushort CAP_DUPLEX = 0x1012;
        const ushort ICAP_XRESOLUTION = 0x1118;
        const ushort ICAP_YRESOLUTION = 0x1119;
        const ushort ICAP_BITDEPTH = 0x112B;

        const ushort TWSX_NATIVE = 0;
        const ushort TWUN_INCHES = 0;
        const ushort TWPT_BW = 0;
        const ushort TWPT_GRAY = 1;
        const ushort TWPT_RGB = 2;

        const uint GHND = 0x0042;

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_VERSION
        {
            public ushort MajorNum;
            public ushort MinorNum;
            public ushort Language;
            public ushort Country;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 34)]
            public byte[] Info;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_IDENTITY
        {
            public uint Id;
            public TW_VERSION Version;
            public ushort ProtocolMajor;
            public ushort ProtocolMinor;
            public uint SupportedGroups;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 34)]
            public byte[] Manufacturer;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 34)]
            public byte[] ProductFamily;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 34)]
            public byte[] ProductName;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_STATUS
        {
            public ushort ConditionCode;
            public ushort Reserved;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_CAPABILITY
        {
            public ushort Cap;
            public ushort ConType;
            public IntPtr hContainer;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_USERINTERFACE
        {
            public ushort ShowUI;
            public ushort ModalUI;
            public IntPtr hParent;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_EVENT
        {
            public IntPtr pEvent;
            public ushort TWMessage;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_PENDINGXFERS
        {
            public ushort Count;
            public uint EOJ;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_FIX32
        {
            public short Whole;
            public ushort Frac;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_FRAME
        {
            public TW_FIX32 Left;
            public TW_FIX32 Top;
            public TW_FIX32 Right;
            public TW_FIX32 Bottom;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        struct TW_IMAGELAYOUT
        {
            public TW_FRAME Frame;
            public uint DocumentNumber;
            public uint PageNumber;
            public uint FrameNumber;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct WIN32_MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int pt_x;
            public int pt_y;
        }

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_Parent(ref TW_IDENTITY origin, IntPtr zeroPtr, uint dg, ushort dat, ushort msg, ref IntPtr hwnd);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_Identity(ref TW_IDENTITY origin, IntPtr zeroPtr, uint dg, ushort dat, ushort msg, ref TW_IDENTITY data);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_StatusDs(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref TW_STATUS status);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_StatusDsm(ref TW_IDENTITY origin, IntPtr zeroPtr, uint dg, ushort dat, ushort msg, ref TW_STATUS status);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_Capability(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref TW_CAPABILITY cap);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_UserInterface(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref TW_USERINTERFACE ui);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_Event(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref TW_EVENT ev);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_ImageNativeXfer(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref IntPtr hDib);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_PendingXfers(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref TW_PENDINGXFERS pending);

        [DllImport("twain_32.dll", EntryPoint = "#1", CallingConvention = CallingConvention.StdCall)]
        static extern ushort DSM_ImageLayout(ref TW_IDENTITY origin, ref TW_IDENTITY dest, uint dg, ushort dat, ushort msg, ref TW_IMAGELAYOUT layout);

        [DllImport("kernel32.dll")]
        static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

        [DllImport("kernel32.dll")]
        static extern IntPtr GlobalLock(IntPtr hMem);

        [DllImport("kernel32.dll")]
        static extern bool GlobalUnlock(IntPtr hMem);

        [DllImport("kernel32.dll")]
        static extern IntPtr GlobalFree(IntPtr hMem);

        [DllImport("kernel32.dll")]
        static extern UIntPtr GlobalSize(IntPtr hMem);

        static byte[] Str32(string s)
        {
            byte[] buf = new byte[34];
            if (!string.IsNullOrEmpty(s))
            {
                byte[] src = Encoding.ASCII.GetBytes(s);
                int len = Math.Min(src.Length, 32);
                Array.Copy(src, buf, len);
            }
            return buf;
        }

        static string ReadStr32(byte[] buf)
        {
            if (buf == null) return "";
            int end = Array.IndexOf(buf, (byte)0);
            if (end < 0) end = buf.Length;
            return Encoding.ASCII.GetString(buf, 0, end).Trim();
        }

        static string JsonStr(string s)
        {
            if (s == null) return "null";
            StringBuilder sb = new StringBuilder();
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

        static string JsonNum(double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value)) return "0";
            return value.ToString("0.##", CultureInfo.InvariantCulture);
        }

        static TW_FIX32 DoubleToFix32(double val)
        {
            int fixedVal = (int)Math.Round(val * 65536.0);
            TW_FIX32 f = new TW_FIX32();
            f.Whole = (short)(fixedVal >> 16);
            f.Frac = (ushort)(fixedVal & 0xFFFF);
            return f;
        }

        static TW_IDENTITY NewAppIdentity()
        {
            TW_IDENTITY id = new TW_IDENTITY();
            id.Id = 0;
            id.Version = new TW_VERSION();
            id.Version.MajorNum = 1;
            id.Version.MinorNum = 0;
            id.Version.Language = (ushort)TWLG_USA;
            id.Version.Country = TWCY_USA;
            id.Version.Info = Str32("Diwan TWAIN Worker");
            id.ProtocolMajor = 1;
            id.ProtocolMinor = 9;
            id.SupportedGroups = DG_CONTROL | DG_IMAGE;
            id.Manufacturer = Str32("Diwan");
            id.ProductFamily = Str32("Scanner Capture");
            id.ProductName = Str32("DiwanTwainWorker");
            return id;
        }

        static TW_IDENTITY NewEmptyIdentity()
        {
            TW_IDENTITY id = new TW_IDENTITY();
            id.Version = new TW_VERSION();
            id.Version.Info = new byte[34];
            id.Manufacturer = new byte[34];
            id.ProductFamily = new byte[34];
            id.ProductName = new byte[34];
            return id;
        }

        static ushort GetConditionCode(ref TW_IDENTITY app, ref TW_IDENTITY ds, bool dsOpen)
        {
            TW_STATUS st = new TW_STATUS();
            ushort rc = dsOpen
                ? DSM_StatusDs(ref app, ref ds, DG_CONTROL, DAT_STATUS, MSG_GET, ref st)
                : DSM_StatusDsm(ref app, IntPtr.Zero, DG_CONTROL, DAT_STATUS, MSG_GET, ref st);
            return rc == TWRC_SUCCESS ? st.ConditionCode : (ushort)0xFFFF;
        }

        static bool TryGetCapOneValueUInt(ref TW_IDENTITY app, ref TW_IDENTITY ds, ushort capId, out uint value)
        {
            value = 0;
            TW_CAPABILITY cap = new TW_CAPABILITY();
            cap.Cap = capId;
            cap.ConType = 0;
            cap.hContainer = IntPtr.Zero;
            ushort rc = DSM_Capability(ref app, ref ds, DG_CONTROL, DAT_CAPABILITY, MSG_GETCURRENT, ref cap);
            if (rc != TWRC_SUCCESS || cap.hContainer == IntPtr.Zero)
            {
                if (cap.hContainer != IntPtr.Zero) GlobalFree(cap.hContainer);
                return false;
            }
            IntPtr p = GlobalLock(cap.hContainer);
            try
            {
                if (p == IntPtr.Zero) return false;
                if (cap.ConType != TWON_ONEVALUE) return false;
                if (GlobalSize(cap.hContainer).ToUInt64() < 6UL) return false;
                ushort itemType = (ushort)Marshal.ReadInt16(p, 0);
                if (itemType == TWTY_BOOL || itemType == TWTY_UINT16)
                {
                    value = (ushort)Marshal.ReadInt16(p, 2);
                    return true;
                }
                if (itemType == TWTY_INT16)
                {
                    value = unchecked((uint)Marshal.ReadInt16(p, 2));
                    return true;
                }
                value = (uint)Marshal.ReadInt32(p, 2);
                return true;
            }
            finally
            {
                if (p != IntPtr.Zero) GlobalUnlock(cap.hContainer);
                GlobalFree(cap.hContainer);
            }
        }

        static ushort SetOneValue(ref TW_IDENTITY app, ref TW_IDENTITY ds, ushort capId, ushort itemType, uint rawItem, out ushort conditionCode)
        {
            conditionCode = 0;
            IntPtr hMem = GlobalAlloc(GHND, (UIntPtr)6);
            if (hMem == IntPtr.Zero) throw new OutOfMemoryException("GlobalAlloc failed for cap 0x" + capId.ToString("X4"));
            try
            {
                IntPtr p = GlobalLock(hMem);
                if (p == IntPtr.Zero) throw new InvalidOperationException("GlobalLock failed for cap 0x" + capId.ToString("X4"));
                try
                {
                    Marshal.WriteInt16(p, 0, (short)itemType);
                    Marshal.WriteInt32(p, 2, unchecked((int)rawItem));
                }
                finally
                {
                    GlobalUnlock(hMem);
                }

                TW_CAPABILITY cap = new TW_CAPABILITY();
                cap.Cap = capId;
                cap.ConType = TWON_ONEVALUE;
                cap.hContainer = hMem;

                ushort rc = DSM_Capability(ref app, ref ds, DG_CONTROL, DAT_CAPABILITY, MSG_SET, ref cap);
                if (rc != TWRC_SUCCESS)
                {
                    conditionCode = GetConditionCode(ref app, ref ds, true);
                }
                return rc;
            }
            finally
            {
                GlobalFree(hMem);
            }
        }

        static ushort SetOneFix32(ref TW_IDENTITY app, ref TW_IDENTITY ds, ushort capId, double val, out ushort conditionCode)
        {
            TW_FIX32 f = DoubleToFix32(val);
            uint packed = (uint)(ushort)f.Whole | ((uint)f.Frac << 16);
            return SetOneValue(ref app, ref ds, capId, TWTY_FIX32, packed, out conditionCode);
        }

        class PageInfo
        {
            public int PageIndex;
            public string Path;
            public string MimeType;
            public int Width;
            public int Height;
            public float DpiX;
            public float DpiY;
            public long Bytes;
            public string Sha256;
            public string Encoding;
            public int Quality;
            public int Components;
            public int BitsPerComponent;
            public int CompressionAttempts;

            public string ToJson()
            {
                return string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"pageIndex\":{0},\"path\":{1},\"mimeType\":{2},\"width\":{3},\"height\":{4},\"dpiX\":{5},\"dpiY\":{6},\"bytes\":{7},\"sha256\":{8},\"encoding\":{9},\"quality\":{10},\"components\":{11},\"bitsPerComponent\":{12},\"compressionAttempts\":{13}}}",
                    PageIndex,
                    JsonStr(Path),
                    JsonStr(MimeType),
                    Width,
                    Height,
                    JsonNum(DpiX),
                    JsonNum(DpiY),
                    Bytes,
                    JsonStr(Sha256),
                    JsonStr(Encoding),
                    Quality,
                    Components,
                    BitsPerComponent,
                    CompressionAttempts);
            }
        }

        static PageInfo SaveDib(
            IntPtr hDib,
            string outDir,
            int pageIndex,
            int maxPages,
            int fallbackDpi,
            string colorMode,
            string effectiveFormat,
            long maxTotalBytes,
            long accumulatedBytes,
            int explicitJpegQuality)
        {
            IntPtr pDib = GlobalLock(hDib);
            if (pDib == IntPtr.Zero) throw new InvalidOperationException("GlobalLock returned null for DIB.");
            try
            {
                ulong globalBytes = GlobalSize(hDib).ToUInt64();
                PageCompressionBudget budget = new PageCompressionBudget();
                budget.PageIndex = pageIndex;
                budget.MaxPages = maxPages;
                budget.MaxTotalBytes = maxTotalBytes;
                budget.AccumulatedBytes = accumulatedBytes;
                budget.ExplicitJpegQuality = explicitJpegQuality;

                EncodedPageResult encoded = DocumentImageEncoder.EncodeDib(
                    pDib,
                    globalBytes,
                    colorMode,
                    effectiveFormat,
                    fallbackDpi,
                    budget);

                string filePath = Path.Combine(
                    outDir,
                    string.Format(CultureInfo.InvariantCulture, "page-{0:D3}{1}", pageIndex, encoded.Extension));
                if (File.Exists(filePath))
                    throw new IOException("Refusing to overwrite existing output file.");

                using (FileStream fs = new FileStream(filePath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    fs.Write(encoded.Bytes, 0, encoded.Bytes.Length);
                    fs.Flush();
                }

                return new PageInfo
                {
                    PageIndex = pageIndex,
                    Path = filePath,
                    MimeType = encoded.MimeType,
                    Width = encoded.Width,
                    Height = encoded.Height,
                    DpiX = encoded.DpiX,
                    DpiY = encoded.DpiY,
                    Bytes = encoded.Bytes.LongLength,
                    Sha256 = encoded.Sha256,
                    Encoding = encoded.Encoding,
                    Quality = encoded.Quality,
                    Components = encoded.Components,
                    BitsPerComponent = encoded.BitsPerComponent,
                    CompressionAttempts = encoded.CompressionAttempts
                };
            }
            finally
            {
                GlobalUnlock(hDib);
            }
        }

        class TwainMessageFilter : IMessageFilter
        {
            public TW_IDENTITY App;
            public TW_IDENTITY Ds;
            public string OutDir;
            public int MaxPages;
            public int RequestedDpi;
            public string ColorMode;
            public string EffectiveFormat;
            public long AccumulatedBytes = 0L;
            public int ExplicitJpegQuality = 0;
            public long MaxTotalBytes = DefaultMaxTotalBytes;
            public List<PageInfo> Pages = new List<PageInfo>();
            public bool TransferError = false;
            public ushort LastRc = 0;
            public ushort LastConditionCode = 0;
            public string LastEvent = "none";
            public bool Done = false;
            public string ErrorMessage = null;

            public bool PreFilterMessage(ref Message m)
            {
                if (Done) return false;

                WIN32_MSG winMsg = new WIN32_MSG();
                winMsg.hwnd = m.HWnd;
                winMsg.message = (uint)m.Msg;
                winMsg.wParam = m.WParam;
                winMsg.lParam = m.LParam;
                winMsg.time = 0;
                winMsg.pt_x = 0;
                winMsg.pt_y = 0;

                IntPtr pMsg = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WIN32_MSG)));
                try
                {
                    Marshal.StructureToPtr(winMsg, pMsg, false);
                    TW_EVENT ev = new TW_EVENT();
                    ev.pEvent = pMsg;
                    ev.TWMessage = 0;

                    ushort rc = DSM_Event(ref App, ref Ds, DG_CONTROL, DAT_EVENT, MSG_PROCESSEVENT, ref ev);

                    if (ev.TWMessage == MSG_XFERREADY)
                    {
                        LastEvent = "MSG_XFERREADY";
                        DoTransfers();
                        Done = true;
                        Application.ExitThread();
                        return true;
                    }
                    if (ev.TWMessage == MSG_CLOSEDSREQ)
                    {
                        LastEvent = "MSG_CLOSEDSREQ";
                        Done = true;
                        Application.ExitThread();
                        return true;
                    }
                    if (ev.TWMessage == MSG_CLOSEDSOK)
                    {
                        LastEvent = "MSG_CLOSEDSOK";
                        Done = true;
                        Application.ExitThread();
                        return true;
                    }

                    return rc == TWRC_DSEVENT;
                }
                finally
                {
                    Marshal.FreeHGlobal(pMsg);
                }
            }

            void DoTransfers()
            {
                while (true)
                {
                    IntPtr hDib = IntPtr.Zero;
                    ushort rc = DSM_ImageNativeXfer(ref App, ref Ds, DG_IMAGE, DAT_IMAGENATIVEXFER, MSG_GET, ref hDib);
                    LastRc = rc;

                    if (rc == TWRC_XFERDONE && hDib != IntPtr.Zero)
                    {
                        try
                        {
                            int pageIdx = Pages.Count + 1;
                            PageInfo info = SaveDib(
                                hDib,
                                OutDir,
                                pageIdx,
                                MaxPages,
                                RequestedDpi,
                                ColorMode,
                                EffectiveFormat,
                                MaxTotalBytes,
                                AccumulatedBytes,
                                ExplicitJpegQuality);
                            Pages.Add(info);
                            AccumulatedBytes += info.Bytes;
                        }
                        catch (Exception ex)
                        {
                            TransferError = true;
                            ErrorMessage = ex.Message;
                        }
                        finally
                        {
                            GlobalFree(hDib);
                        }
                    }
                    else
                    {
                        if (hDib != IntPtr.Zero) GlobalFree(hDib);
                        LastConditionCode = GetConditionCode(ref App, ref Ds, true);
                        if (rc == TWRC_CANCEL)
                        {
                            LastEvent = "TWRC_CANCEL";
                            break;
                        }
                        TransferError = true;
                        ErrorMessage = string.Format(
                            CultureInfo.InvariantCulture,
                            "DAT_IMAGENATIVEXFER failed RC={0} CC={1}",
                            rc,
                            LastConditionCode);
                        break;
                    }

                    TW_PENDINGXFERS pending = new TW_PENDINGXFERS();
                    ushort endRc = DSM_PendingXfers(ref App, ref Ds, DG_CONTROL, DAT_PENDINGXFERS, MSG_ENDXFER, ref pending);

                    if (endRc != TWRC_SUCCESS || pending.Count == 0 || TransferError)
                    {
                        break;
                    }

                    if (Pages.Count >= MaxPages)
                    {
                        TW_PENDINGXFERS resetPending = new TW_PENDINGXFERS();
                        DSM_PendingXfers(ref App, ref Ds, DG_CONTROL, DAT_PENDINGXFERS, MSG_RESET, ref resetPending);
                        break;
                    }
                }
            }
        }

        static void EmitErrorJson(string mode, string errorCode, string error)
        {
            if (mode == "probe")
            {
                Console.WriteLine(string.Format(
                    CultureInfo.InvariantCulture,
                    "{{\"ok\":false,\"mode\":\"probe\",\"driverAvailable\":false,\"online\":false,\"productName\":null,\"manufacturer\":null,\"supportsDuplex\":false,\"maxAdfSheets\":{0},\"errorCode\":{1},\"error\":{2}}}",
                    MaxAdfSheets,
                    JsonStr(errorCode),
                    JsonStr(error)));
                return;
            }
            Console.WriteLine(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"ok\":false,\"mode\":{0},\"capturedPages\":0,\"timedOut\":false,\"statusCode\":0,\"conditionCode\":0,\"elapsedMs\":0,\"errorCode\":{1},\"error\":{2},\"pages\":[]}}",
                JsonStr(string.IsNullOrEmpty(mode) ? "unknown" : mode),
                JsonStr(errorCode),
                JsonStr(error)));
        }

        static void EmitProbeJson(bool ok, bool driverAvailable, bool online, string productName, string manufacturer, bool supportsDuplex, string errorCode, string error)
        {
            Console.WriteLine(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"ok\":{0},\"mode\":\"probe\",\"driverAvailable\":{1},\"online\":{2},\"productName\":{3},\"manufacturer\":{4},\"supportsDuplex\":{5},\"maxAdfSheets\":{6},\"errorCode\":{7},\"error\":{8}}}",
                ok ? "true" : "false",
                driverAvailable ? "true" : "false",
                online ? "true" : "false",
                JsonStr(productName),
                JsonStr(manufacturer),
                supportsDuplex ? "true" : "false",
                MaxAdfSheets,
                JsonStr(errorCode),
                JsonStr(error)));
        }

        static int RunProbe(string matchFilter)
        {
            Form form = new Form();
            form.ShowInTaskbar = false;
            form.WindowState = FormWindowState.Minimized;
            form.Text = "Diwan TWAIN Probe Host";
            IntPtr hwnd = form.Handle;

            TW_IDENTITY app = NewAppIdentity();
            TW_IDENTITY ds = NewEmptyIdentity();
            bool dsmOpen = false;
            bool dsOpen = false;

            try
            {
                ushort openDsmRc = DSM_Parent(ref app, IntPtr.Zero, DG_CONTROL, DAT_PARENT, MSG_OPENDSM, ref hwnd);
                if (openDsmRc != TWRC_SUCCESS)
                {
                    EmitProbeJson(false, false, false, null, null, false, "MISSING_DRIVER",
                        string.Format(CultureInfo.InvariantCulture, "MSG_OPENDSM failed RC={0}", openDsmRc));
                    return 2;
                }
                dsmOpen = true;

                bool found = false;
                TW_IDENTITY candidate = NewEmptyIdentity();
                ushort listRc = DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_GETFIRST, ref candidate);
                while (listRc == TWRC_SUCCESS)
                {
                    string name = ReadStr32(candidate.ProductName);
                    if (name.IndexOf(matchFilter, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        ds = candidate;
                        found = true;
                        break;
                    }
                    listRc = DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_GETNEXT, ref candidate);
                }

                if (!found)
                {
                    EmitProbeJson(false, false, false, null, null, false, "MISSING_DRIVER",
                        "No TWAIN Data Source matching '" + matchFilter + "'.");
                    return 3;
                }

                string productName = ReadStr32(ds.ProductName);
                string manufacturer = ReadStr32(ds.Manufacturer);

                ushort openDsRc = DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_OPENDS, ref ds);
                if (openDsRc != TWRC_SUCCESS)
                {
                    ushort cc = GetConditionCode(ref app, ref ds, false);
                    EmitProbeJson(false, true, false, productName, manufacturer, false, "DEVICE_OFFLINE",
                        string.Format(CultureInfo.InvariantCulture, "MSG_OPENDS failed RC={0} CC={1}", openDsRc, cc));
                    return 4;
                }
                dsOpen = true;

                uint onlineRaw;
                bool onlineRead = TryGetCapOneValueUInt(ref app, ref ds, CAP_DEVICEONLINE, out onlineRaw);
                bool online = !onlineRead || onlineRaw != 0U;

                uint duplexRaw;
                bool duplexRead = TryGetCapOneValueUInt(ref app, ref ds, CAP_DUPLEX, out duplexRaw);
                bool supportsDuplex = duplexRead && duplexRaw != 0U;

                if (!online)
                {
                    EmitProbeJson(false, true, false, productName, manufacturer, supportsDuplex, "DEVICE_OFFLINE",
                        "Scanner reported offline via CAP_DEVICEONLINE.");
                    return 4;
                }

                EmitProbeJson(true, true, true, productName, manufacturer, supportsDuplex, null, null);
                return 0;
            }
            catch (Exception ex)
            {
                EmitProbeJson(false, false, false, null, null, false, "DEVICE_OFFLINE", ex.Message);
                return 1;
            }
            finally
            {
                if (dsOpen)
                {
                    DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_CLOSEDS, ref ds);
                }
                if (dsmOpen)
                {
                    DSM_Parent(ref app, IntPtr.Zero, DG_CONTROL, DAT_PARENT, MSG_CLOSEDSM, ref hwnd);
                }
                form.Dispose();
            }
        }
        static void EmitCaptureJson(
            bool ok,
            int capturedCount,
            bool timedOut,
            ushort statusCode,
            ushort conditionCode,
            long elapsedMs,
            string errorCode,
            string error,
            List<PageInfo> pages)
        {
            StringBuilder pagesJson = new StringBuilder();
            pagesJson.Append('[');
            if (pages != null)
            {
                for (int i = 0; i < pages.Count; i++)
                {
                    if (i > 0) pagesJson.Append(',');
                    pagesJson.Append(pages[i].ToJson());
                }
            }
            pagesJson.Append(']');

            Console.WriteLine(string.Format(
                CultureInfo.InvariantCulture,
                "{{\"ok\":{0},\"mode\":\"capture\",\"capturedPages\":{1},\"timedOut\":{2},\"statusCode\":{3},\"conditionCode\":{4},\"elapsedMs\":{5},\"errorCode\":{6},\"error\":{7},\"pages\":{8}}}",
                ok ? "true" : "false",
                capturedCount,
                timedOut ? "true" : "false",
                statusCode,
                conditionCode,
                elapsedMs,
                JsonStr(errorCode),
                JsonStr(error),
                pagesJson.ToString()));
        }

        static bool IsCapOk(ushort rc)
        {
            return rc == TWRC_SUCCESS || rc == TWRC_CHECKSTATUS;
        }

        static int RunCapture(
            string matchFilter,
            string source,
            int dpi,
            string color,
            string effectiveFormat,
            int maxPages,
            int timeoutSec,
            bool showUi,
            string outDir,
            long maxTotalBytes,
            int explicitJpegQuality)
        {
            Stopwatch sw = Stopwatch.StartNew();
            if (string.IsNullOrEmpty(outDir) || !Path.IsPathRooted(outDir))
            {
                EmitErrorJson("capture", "INVALID_ARGS", "--out-dir must be an absolute rooted path.");
                return 64;
            }
            Directory.CreateDirectory(outDir);

            Form form = new Form();
            form.ShowInTaskbar = false;
            form.WindowState = FormWindowState.Minimized;
            form.Text = "Diwan TWAIN Worker Host";
            IntPtr hwnd = form.Handle;

            TW_IDENTITY app = NewAppIdentity();
            TW_IDENTITY ds = NewEmptyIdentity();
            bool dsmOpen = false;
            bool dsOpen = false;
            bool dsEnabled = false;
            bool timedOut = false;
            ushort finalStatusCode = 0;
            ushort finalCc = 0;
            string errorCode = null;
            string errorMsg = null;
            List<PageInfo> captured = new List<PageInfo>();
            TwainMessageFilter filter = null;
            System.Windows.Forms.Timer timer = null;

            try
            {
                ushort openDsmRc = DSM_Parent(ref app, IntPtr.Zero, DG_CONTROL, DAT_PARENT, MSG_OPENDSM, ref hwnd);
                if (openDsmRc != TWRC_SUCCESS)
                {
                    finalStatusCode = openDsmRc;
                    errorCode = "MISSING_DRIVER";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "MSG_OPENDSM failed RC={0}", openDsmRc);
                    return 2;
                }
                dsmOpen = true;

                bool found = false;
                TW_IDENTITY candidate = NewEmptyIdentity();
                ushort listRc = DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_GETFIRST, ref candidate);
                while (listRc == TWRC_SUCCESS)
                {
                    string name = ReadStr32(candidate.ProductName);
                    if (name.IndexOf(matchFilter, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        ds = candidate;
                        found = true;
                        break;
                    }
                    listRc = DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_GETNEXT, ref candidate);
                }

                if (!found)
                {
                    finalStatusCode = TWRC_FAILURE;
                    errorCode = "MISSING_DRIVER";
                    errorMsg = "No TWAIN Data Source matching '" + matchFilter + "'.";
                    return 3;
                }

                ushort openDsRc = DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_OPENDS, ref ds);
                if (openDsRc != TWRC_SUCCESS)
                {
                    finalStatusCode = openDsRc;
                    finalCc = GetConditionCode(ref app, ref ds, false);
                    errorCode = "DEVICE_OFFLINE";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "MSG_OPENDS failed RC={0} CC={1}", openDsRc, finalCc);
                    return 4;
                }
                dsOpen = true;

                ushort cc;
                ushort rc;

                rc = SetOneValue(ref app, ref ds, ICAP_XFERMECH, TWTY_UINT16, TWSX_NATIVE, out cc);
                if (!IsCapOk(rc))
                {
                    finalStatusCode = rc; finalCc = cc; errorCode = "UNSUPPORTED_CAPABILITY";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "ICAP_XFERMECH failed RC={0} CC={1}", rc, cc);
                    return 5;
                }

                rc = SetOneValue(ref app, ref ds, ICAP_UNITS, TWTY_UINT16, TWUN_INCHES, out cc);
                if (!IsCapOk(rc))
                {
                    finalStatusCode = rc; finalCc = cc; errorCode = "UNSUPPORTED_CAPABILITY";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "ICAP_UNITS failed RC={0} CC={1}", rc, cc);
                    return 5;
                }

                bool isAdf = (source == "adf");
                rc = SetOneValue(ref app, ref ds, CAP_FEEDERENABLED, TWTY_BOOL, isAdf ? 1u : 0u, out cc);
                if (!IsCapOk(rc))
                {
                    finalStatusCode = rc; finalCc = cc; errorCode = "UNSUPPORTED_CAPABILITY";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "CAP_FEEDERENABLED failed RC={0} CC={1}", rc, cc);
                    return 5;
                }

                uint xferCountVal = isAdf ? unchecked((uint)(short)-1) : 1u;
                SetOneValue(ref app, ref ds, CAP_XFERCOUNT, TWTY_INT16, xferCountVal, out cc);

                ushort pixelType = color == "bw" ? TWPT_BW : (color == "color" ? TWPT_RGB : TWPT_GRAY);
                rc = SetOneValue(ref app, ref ds, ICAP_PIXELTYPE, TWTY_UINT16, pixelType, out cc);
                if (!IsCapOk(rc))
                {
                    finalStatusCode = rc; finalCc = cc; errorCode = "UNSUPPORTED_CAPABILITY";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "ICAP_PIXELTYPE failed RC={0} CC={1}", rc, cc);
                    return 5;
                }

                // Do NOT set ICAP_BITDEPTH=24 for RGB: Ricoh SP 3500SF returns RC=1 CC=10 (TWCC_BADVALUE)
                // and auto-selects 24-bpp RGB when ICAP_PIXELTYPE=TWPT_RGB.
                if (color == "bw")
                {
                    SetOneValue(ref app, ref ds, ICAP_BITDEPTH, TWTY_UINT16, 1u, out cc);
                }
                else if (color == "gray")
                {
                    SetOneValue(ref app, ref ds, ICAP_BITDEPTH, TWTY_UINT16, 8u, out cc);
                }

                rc = SetOneFix32(ref app, ref ds, ICAP_XRESOLUTION, dpi, out cc);
                if (!IsCapOk(rc))
                {
                    finalStatusCode = rc; finalCc = cc; errorCode = "UNSUPPORTED_CAPABILITY";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "ICAP_XRESOLUTION failed RC={0} CC={1}", rc, cc);
                    return 5;
                }

                rc = SetOneFix32(ref app, ref ds, ICAP_YRESOLUTION, dpi, out cc);
                if (!IsCapOk(rc))
                {
                    finalStatusCode = rc; finalCc = cc; errorCode = "UNSUPPORTED_CAPABILITY";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "ICAP_YRESOLUTION failed RC={0} CC={1}", rc, cc);
                    return 5;
                }

                // A4 frame (210 x 297 mm -> 8.27 x 11.69 in)
                TW_IMAGELAYOUT layout = new TW_IMAGELAYOUT();
                layout.Frame.Left = DoubleToFix32(0.0);
                layout.Frame.Top = DoubleToFix32(0.0);
                layout.Frame.Right = DoubleToFix32(8.27);
                layout.Frame.Bottom = DoubleToFix32(11.69);
                layout.DocumentNumber = 1;
                layout.PageNumber = 1;
                layout.FrameNumber = 1;
                DSM_ImageLayout(ref app, ref ds, DG_IMAGE, DAT_IMAGELAYOUT, MSG_SET, ref layout);

                filter = new TwainMessageFilter();
                filter.App = app;
                filter.Ds = ds;
                filter.OutDir = outDir;
                filter.MaxPages = maxPages;
                filter.RequestedDpi = dpi;
                filter.ColorMode = color;
                filter.EffectiveFormat = effectiveFormat;
                filter.MaxTotalBytes = maxTotalBytes;
                filter.ExplicitJpegQuality = explicitJpegQuality;
                filter.AccumulatedBytes = 0L;
                Application.AddMessageFilter(filter);

                timer = new System.Windows.Forms.Timer();
                timer.Interval = Math.Max(1000, timeoutSec * 1000);
                timer.Tick += delegate
                {
                    timedOut = true;
                    timer.Stop();
                    Application.ExitThread();
                };
                timer.Start();

                TW_USERINTERFACE ui = new TW_USERINTERFACE();
                ui.ShowUI = showUi ? (ushort)1 : (ushort)0;
                ui.ModalUI = 0;
                ui.hParent = hwnd;

                ushort enableRc = DSM_UserInterface(ref app, ref ds, DG_CONTROL, DAT_USERINTERFACE, MSG_ENABLEDS, ref ui);
                if (enableRc != TWRC_SUCCESS && enableRc != TWRC_CHECKSTATUS)
                {
                    finalStatusCode = enableRc;
                    finalCc = GetConditionCode(ref app, ref ds, true);
                    errorCode = "DEVICE_OFFLINE";
                    errorMsg = string.Format(CultureInfo.InvariantCulture, "MSG_ENABLEDS failed RC={0} CC={1}", enableRc, finalCc);
                    return 5;
                }
                dsEnabled = true;

                Application.Run();

                captured = filter.Pages;
                finalStatusCode = filter.LastRc;
                finalCc = filter.LastConditionCode;
                if (filter.ErrorMessage != null)
                {
                    errorMsg = filter.ErrorMessage;
                    errorCode = "TRANSFER_FAILED";
                }

                if (timedOut)
                {
                    errorCode = "TIMEOUT";
                    if (errorMsg == null) errorMsg = "Capture timed out after " + timeoutSec.ToString(CultureInfo.InvariantCulture) + " seconds.";
                    return 124;
                }
                if (filter.TransferError)
                {
                    return 6;
                }
                if (captured.Count == 0)
                {
                    if (filter.LastEvent == "TWRC_CANCEL" || filter.LastEvent == "MSG_CLOSEDSREQ")
                    {
                        errorCode = "CANCELLED";
                        errorMsg = "Capture was cancelled by the scanner or operator.";
                        return 8;
                    }
                    errorCode = "NO_PAGES";
                    errorMsg = "No pages were captured from the scanner.";
                    return 6;
                }
                return 0;
            }
            catch (Exception ex)
            {
                errorCode = "WORKER_ERROR";
                errorMsg = ex.Message;
                return 1;
            }
            finally
            {
                if (timer != null)
                {
                    timer.Stop();
                    timer.Dispose();
                }
                if (filter != null)
                {
                    Application.RemoveMessageFilter(filter);
                }
                if (dsEnabled)
                {
                    TW_USERINTERFACE disableUi = new TW_USERINTERFACE();
                    disableUi.ShowUI = 0;
                    disableUi.ModalUI = 0;
                    disableUi.hParent = hwnd;
                    DSM_UserInterface(ref app, ref ds, DG_CONTROL, DAT_USERINTERFACE, MSG_DISABLEDS, ref disableUi);
                }
                if (dsOpen)
                {
                    DSM_Identity(ref app, IntPtr.Zero, DG_CONTROL, DAT_IDENTITY, MSG_CLOSEDS, ref ds);
                }
                if (dsmOpen)
                {
                    DSM_Parent(ref app, IntPtr.Zero, DG_CONTROL, DAT_PARENT, MSG_CLOSEDSM, ref hwnd);
                }
                form.Dispose();
                sw.Stop();

                bool ok = captured.Count > 0 && !timedOut && errorCode == null && errorMsg == null;
                EmitCaptureJson(ok, captured.Count, timedOut, finalStatusCode, finalCc, sw.ElapsedMilliseconds, errorCode, errorMsg, captured);
            }
        }

        [STAThread]
        static int Main(string[] args)
        {
            string mode = "";
            string matchFilter = "SP 3500SF";
            string source = "flatbed";
            int dpi = 300;
            string color = "gray";
            string format = "auto";
            int maxPages = -1;
            int timeoutSec = -1;
            bool showUi = false;
            string outDir = null;
            int jpegQuality = 0;
            long maxTotalBytes = DefaultMaxTotalBytes;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (i + 1 >= args.Length)
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "Missing value for argument: " + a);
                    return 64;
                }
                string v = args[++i];

                if (a == "--mode") { mode = v.Trim().ToLowerInvariant(); }
                else if (a == "--match") { matchFilter = v.Trim(); }
                else if (a == "--source") { source = v.Trim().ToLowerInvariant(); }
                else if (a == "--dpi")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out dpi))
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "Invalid --dpi integer: " + v);
                        return 64;
                    }
                }
                else if (a == "--color") { color = v.Trim().ToLowerInvariant(); }
                else if (a == "--format") { format = v.Trim().ToLowerInvariant(); }
                else if (a == "--max-pages")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out maxPages))
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "Invalid --max-pages integer: " + v);
                        return 64;
                    }
                }
                else if (a == "--timeout-sec")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out timeoutSec))
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "Invalid --timeout-sec integer: " + v);
                        return 64;
                    }
                }
                else if (a == "--show-ui")
                {
                    if (!bool.TryParse(v, out showUi))
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "Invalid --show-ui boolean: " + v);
                        return 64;
                    }
                }
                else if (a == "--out-dir") { outDir = v.Trim(); }
                else if (a == "--jpeg-quality")
                {
                    if (!int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out jpegQuality))
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "Invalid --jpeg-quality integer: " + v);
                        return 64;
                    }
                    if (jpegQuality < 60 || jpegQuality > 95)
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "--jpeg-quality must be between 60 and 95.");
                        return 64;
                    }
                }
                else if (a == "--max-total-bytes")
                {
                    if (!long.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out maxTotalBytes))
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "Invalid --max-total-bytes integer: " + v);
                        return 64;
                    }
                    if (maxTotalBytes < MinMaxTotalBytes || maxTotalBytes > MaxAllowedTotalBytes)
                    {
                        EmitErrorJson(mode, "INVALID_ARGS", "--max-total-bytes must be between 1048576 and 26214400.");
                        return 64;
                    }
                }
                else
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "Unknown argument: " + a);
                    return 64;
                }
            }

            if (mode != "probe" && mode != "capture")
            {
                EmitErrorJson(mode, "INVALID_ARGS", "--mode must be 'probe' or 'capture'.");
                return 64;
            }
            if (string.IsNullOrEmpty(matchFilter) || matchFilter.Length > 64)
            {
                EmitErrorJson(mode, "INVALID_ARGS", "--match must be 1..64 characters.");
                return 64;
            }
            if (timeoutSec < 0)
            {
                timeoutSec = (mode == "probe") ? 15 : 90;
            }
            int maxTimeoutSec = (mode == "probe") ? MaxProbeTimeoutSec : MaxCaptureTimeoutSec;
            if (timeoutSec < 5 || timeoutSec > maxTimeoutSec)
            {
                EmitErrorJson(mode, "INVALID_ARGS", "--timeout-sec must be between 5 and " + maxTimeoutSec.ToString(CultureInfo.InvariantCulture) + ".");
                return 64;
            }

            if (mode == "capture")
            {
                if (source != "flatbed" && source != "adf")
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--source must be 'flatbed' or 'adf'.");
                    return 64;
                }
                if (dpi != 150 && dpi != 200 && dpi != 300)
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--dpi must be 150, 200, or 300.");
                    return 64;
                }
                if (color != "gray" && color != "color" && color != "bw")
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--color must be 'gray', 'color', or 'bw'.");
                    return 64;
                }
                if (format != "auto" && format != "png" && format != "jpeg")
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--format must be 'auto', 'png', or 'jpeg'.");
                    return 64;
                }
                if (maxPages < 0)
                {
                    maxPages = (source == "adf") ? MaxAdfSheets : 1;
                }
                if (maxPages < 1 || maxPages > MaxAdfSheets)
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--max-pages must be between 1 and 35.");
                    return 64;
                }
                if (source == "flatbed" && maxPages != 1)
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--max-pages must be 1 for flatbed.");
                    return 64;
                }
                if (string.IsNullOrEmpty(outDir))
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--out-dir is required for --mode capture.");
                    return 64;
                }
                if (!Path.IsPathRooted(outDir))
                {
                    EmitErrorJson(mode, "INVALID_ARGS", "--out-dir must be an absolute rooted path.");
                    return 64;
                }
            }

            string effectiveFormat = format;

            // Enforce Ricoh COLCFG.INI rule: "Multiple accesses to Scan Manager are not allowed"
            using (Mutex deviceLock = new Mutex(false, DeviceMutexName))
            {
                bool acquired = false;
                try
                {
                    try
                    {
                        acquired = deviceLock.WaitOne(0, false);
                    }
                    catch (AbandonedMutexException)
                    {
                        // Previous holder terminated abruptly (e.g., watchdog kill after empty-ADF hang).
                        acquired = true;
                    }

                    if (!acquired)
                    {
                        EmitErrorJson(mode, "DEVICE_BUSY", "Another Diwan TWAIN worker process holds the scanner lock.");
                        return 7;
                    }

                    if (mode == "probe")
                    {
                        return RunProbe(matchFilter);
                    }
                    return RunCapture(matchFilter, source, dpi, color, effectiveFormat, maxPages, timeoutSec, showUi, outDir, maxTotalBytes, jpegQuality);
                }
                finally
                {
                    if (acquired)
                    {
                        try { deviceLock.ReleaseMutex(); } catch { }
                    }
                }
            }
        }
    }
}