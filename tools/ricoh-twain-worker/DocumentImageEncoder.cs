using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace DiwanTwainWorker
{
    public sealed class EncodedPageResult
    {
        public byte[] Bytes;
        public string MimeType;
        public string Extension;
        public string Encoding;
        public int Quality;
        public int Components;
        public int BitsPerComponent;
        public int Width;
        public int Height;
        public float DpiX;
        public float DpiY;
        public int CompressionAttempts;
        public string Sha256;
    }

    public sealed class PageCompressionBudget
    {
        public int PageIndex;
        public int MaxPages;
        public long MaxTotalBytes;
        public long AccumulatedBytes;
        public int ExplicitJpegQuality;
    }

    public static class DocumentImageEncoder
    {
        const long MaxDibDimension = 16384L;
        const long MaxDibBytes = 256L * 1024L * 1024L;
        const long MaxDecodedRgbaBytes = 64L * 1024L * 1024L;
        const long DefaultMaxTotalBytes = 25600000L;

        static readonly byte[] PngSignature = new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
        static readonly uint[] Crc32Table = BuildCrc32Table();

        static uint[] BuildCrc32Table()
        {
            uint[] table = new uint[256];
            for (uint n = 0; n < 256; n++)
            {
                uint c = n;
                for (int k = 0; k < 8; k++)
                {
                    if ((c & 1u) != 0u) c = 0xEDB88320u ^ (c >> 1);
                    else c >>= 1;
                }
                table[n] = c;
            }
            return table;
        }

        static uint UpdateCrc32(uint crc, byte[] buf, int offset, int count)
        {
            uint c = crc;
            int end = offset + count;
            for (int i = offset; i < end; i++)
            {
                c = Crc32Table[(c ^ buf[i]) & 0xFFu] ^ (c >> 8);
            }
            return c;
        }

        static uint UpdateAdler32(uint adler, byte[] buf, int offset, int count)
        {
            uint s1 = adler & 0xFFFFu;
            uint s2 = (adler >> 16) & 0xFFFFu;
            int idx = offset;
            int remaining = count;
            while (remaining > 0)
            {
                int chunk = remaining > 5552 ? 5552 : remaining;
                for (int i = 0; i < chunk; i++)
                {
                    s1 += buf[idx++];
                    s2 += s1;
                }
                s1 %= 65521u;
                s2 %= 65521u;
                remaining -= chunk;
            }
            return (s2 << 16) | s1;
        }

        static void WriteBE32(Stream s, uint val)
        {
            s.WriteByte((byte)((val >> 24) & 0xFF));
            s.WriteByte((byte)((val >> 16) & 0xFF));
            s.WriteByte((byte)((val >> 8) & 0xFF));
            s.WriteByte((byte)(val & 0xFF));
        }

        static void WriteBE32(byte[] dst, int offset, uint val)
        {
            dst[offset] = (byte)((val >> 24) & 0xFF);
            dst[offset + 1] = (byte)((val >> 16) & 0xFF);
            dst[offset + 2] = (byte)((val >> 8) & 0xFF);
            dst[offset + 3] = (byte)(val & 0xFF);
        }

        static int ReadBE16(byte[] src, int offset)
        {
            return (src[offset] << 8) | src[offset + 1];
        }

        static void WritePngChunk(Stream s, string chunkType, byte[] data)
        {
            byte[] typeBytes = Encoding.ASCII.GetBytes(chunkType);
            int dataLen = data == null ? 0 : data.Length;
            WriteBE32(s, (uint)dataLen);
            s.Write(typeBytes, 0, 4);
            uint crc = UpdateCrc32(0xFFFFFFFFu, typeBytes, 0, 4);
            if (dataLen > 0)
            {
                s.Write(data, 0, dataLen);
                crc = UpdateCrc32(crc, data, 0, dataLen);
            }
            WriteBE32(s, crc ^ 0xFFFFFFFFu);
        }

        static string ComputeSha256Hex(byte[] data)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(data);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++)
                {
                    sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                }
                return sb.ToString();
            }
        }

        static float SafeDpi(float dpi, int fallback)
        {
            if (dpi > 0f && !float.IsNaN(dpi) && !float.IsInfinity(dpi)) return dpi;
            return fallback > 0 ? (float)fallback : 300f;
        }

        static byte ClampLum(int r, int g, int b)
        {
            int v = (r * 299 + g * 587 + b * 114) / 1000;
            if (v < 0) return 0;
            if (v > 255) return 255;
            return (byte)v;
        }

        public static EncodedPageResult EncodeDib(
            IntPtr pDib,
            ulong globalBytes,
            string colorMode,
            string formatMode,
            int fallbackDpi,
            PageCompressionBudget budget)
        {
            if (pDib == IntPtr.Zero)
                throw new InvalidOperationException("DIB pointer is null.");
            if (globalBytes < 40UL || globalBytes > (ulong)MaxDibBytes || globalBytes > (ulong)(int.MaxValue - 14))
                throw new InvalidOperationException("DIB buffer size is outside safe limits (40 bytes to 256 MiB).");

            int biSize = Marshal.ReadInt32(pDib, 0);
            int biWidth = Marshal.ReadInt32(pDib, 4);
            int biHeight = Marshal.ReadInt32(pDib, 8);
            short biBitCount = Marshal.ReadInt16(pDib, 14);
            int biCompression = Marshal.ReadInt32(pDib, 16);
            int biXPelsPerMeter = Marshal.ReadInt32(pDib, 24);
            int biYPelsPerMeter = Marshal.ReadInt32(pDib, 28);
            int biClrUsed = Marshal.ReadInt32(pDib, 32);

            if (biSize < 40 || biClrUsed < 0 || biClrUsed > 256)
                throw new InvalidOperationException("DIB header size or palette count is invalid.");
            if (biBitCount != 1 && biBitCount != 4 && biBitCount != 8 && biBitCount != 24 && biBitCount != 32)
                throw new InvalidOperationException("DIB bit depth is unsupported.");
            if (biWidth <= 0 || (long)biWidth > MaxDibDimension || biHeight == 0 || Math.Abs((long)biHeight) > MaxDibDimension)
                throw new InvalidOperationException("DIB dimensions are outside safe limits (1..16384).");

            int width = biWidth;
            int height = (int)Math.Abs((long)biHeight);
            long colorTableBytes;
            long stride;
            long computedSize;
            long headerSizeLong;
            long rgbaBytes;
            checked
            {
                if (biClrUsed > 0)
                    colorTableBytes = (long)biClrUsed * 4L;
                else if (biBitCount <= 8)
                    colorTableBytes = (1L << biBitCount) * 4L;
                else if (biCompression == 3 && biSize == 40)
                    colorTableBytes = 12L;
                else
                    colorTableBytes = 0L;

                stride = ((((long)width * (long)biBitCount) + 31L) / 32L) * 4L;
                computedSize = (long)biSize + colorTableBytes + (stride * (long)height);
                headerSizeLong = 14L + (long)biSize + colorTableBytes;
                rgbaBytes = (long)width * (long)height * 4L;
            }

            if (computedSize <= 0L || computedSize > MaxDibBytes || computedSize > (long)globalBytes)
                throw new InvalidOperationException("DIB computed size exceeds safe memory cap or allocated buffer.");
            if (headerSizeLong <= 14L || headerSizeLong > MaxDibBytes || headerSizeLong > checked(14L + computedSize))
                throw new InvalidOperationException("DIB header size exceeds safe buffer bounds.");
            if (rgbaBytes <= 0L || rgbaBytes > MaxDecodedRgbaBytes)
                throw new InvalidOperationException("Decoded image exceeds 64 MiB RGBA pixel budget.");

            float dpiX = biXPelsPerMeter > 0 ? (float)(biXPelsPerMeter * 0.0254) : (float)fallbackDpi;
            float dpiY = biYPelsPerMeter > 0 ? (float)(biYPelsPerMeter * 0.0254) : (float)fallbackDpi;
            dpiX = SafeDpi(dpiX, fallbackDpi);
            dpiY = SafeDpi(dpiY, fallbackDpi);

            string normColor = string.IsNullOrEmpty(colorMode) ? "gray" : colorMode.Trim().ToLowerInvariant();
            string normFormat = string.IsNullOrEmpty(formatMode) ? "auto" : formatMode.Trim().ToLowerInvariant();

            if (biCompression == 0)
            {
                int palCount = biBitCount <= 8 ? (biClrUsed > 0 ? biClrUsed : (1 << biBitCount)) : 0;
                if (palCount > 0 && (long)biSize + (long)palCount * 4L > computedSize)
                    throw new InvalidOperationException("DIB palette exceeds buffer bounds.");

                byte[] palB = null;
                byte[] palG = null;
                byte[] palR = null;
                byte[] palLum = null;
                if (palCount > 0)
                {
                    palB = new byte[palCount];
                    palG = new byte[palCount];
                    palR = new byte[palCount];
                    palLum = new byte[palCount];
                    byte[] palRaw = new byte[palCount * 4];
                    Marshal.Copy(new IntPtr(pDib.ToInt64() + biSize), palRaw, 0, palRaw.Length);
                    for (int i = 0; i < palCount; i++)
                    {
                        byte b = palRaw[i * 4];
                        byte g = palRaw[i * 4 + 1];
                        byte r = palRaw[i * 4 + 2];
                        palB[i] = b;
                        palG[i] = g;
                        palR[i] = r;
                        palLum[i] = ClampLum(r, g, b);
                    }
                }

                long pixelsBase = pDib.ToInt64() + (long)biSize + colorTableBytes;
                bool bottomUp = biHeight > 0;
                int srcStride = (int)stride;

                if (normColor == "bw")
                {
                    byte[] packed = DecodeBiRgbTo1bpp(pixelsBase, srcStride, width, height, biBitCount, bottomUp, palLum);
                    return EncodeRaw1bpp(packed, width, height, dpiX, dpiY, normFormat, budget);
                }
                if (normColor == "color")
                {
                    byte[] bgr24 = DecodeBiRgbToBgr24(pixelsBase, srcStride, width, height, biBitCount, bottomUp, palB, palG, palR);
                    return EncodeRawBgr24(bgr24, width, height, dpiX, dpiY, normFormat, budget);
                }
                byte[] gray8 = DecodeBiRgbToGray8(pixelsBase, srcStride, width, height, biBitCount, bottomUp, palLum);
                return EncodeRawGray8(gray8, width, height, dpiX, dpiY, normFormat, budget);
            }

            // Fallback for rare non-BI_RGB DIBs (e.g. BI_BITFIELDS or RLE) via GDI+ Bitmap.
            long totalBmpSizeLong = checked(14L + computedSize);
            if (totalBmpSizeLong <= 14L || totalBmpSizeLong > (long)int.MaxValue)
                throw new InvalidOperationException("DIB exceeds safe memory buffer size.");

            byte[] bmpBytes = new byte[(int)totalBmpSizeLong];
            bmpBytes[0] = (byte)'B';
            bmpBytes[1] = (byte)'M';
            Array.Copy(BitConverter.GetBytes((int)totalBmpSizeLong), 0, bmpBytes, 2, 4);
            Array.Copy(BitConverter.GetBytes((int)headerSizeLong), 0, bmpBytes, 10, 4);
            Marshal.Copy(pDib, bmpBytes, 14, (int)computedSize);

            using (MemoryStream ms = new MemoryStream(bmpBytes))
            using (Bitmap rawBmp = new Bitmap(ms))
            {
                if (biXPelsPerMeter <= 0 || biYPelsPerMeter <= 0)
                {
                    rawBmp.SetResolution(fallbackDpi, fallbackDpi);
                }
                float outDpiX = SafeDpi(rawBmp.HorizontalResolution, fallbackDpi);
                float outDpiY = SafeDpi(rawBmp.VerticalResolution, fallbackDpi);
                using (Bitmap bgrBmp = new Bitmap(rawBmp.Width, rawBmp.Height, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
                {
                    bgrBmp.SetResolution(outDpiX, outDpiY);
                    using (Graphics g = Graphics.FromImage(bgrBmp))
                    {
                        g.Clear(System.Drawing.Color.White);
                        g.DrawImage(rawBmp, new Rectangle(0, 0, rawBmp.Width, rawBmp.Height));
                    }
                    int bw = bgrBmp.Width;
                    int bh = bgrBmp.Height;
                    BitmapData bd = bgrBmp.LockBits(new Rectangle(0, 0, bw, bh), ImageLockMode.ReadOnly, System.Drawing.Imaging.PixelFormat.Format24bppRgb);
                    try
                    {
                        byte[] rowBuf = new byte[Math.Abs(bd.Stride)];
                        if (normColor == "color")
                        {
                            byte[] bgr24 = new byte[bw * 3 * bh];
                            for (int y = 0; y < bh; y++)
                            {
                                IntPtr rowPtr = new IntPtr(bd.Scan0.ToInt64() + (long)y * bd.Stride);
                                Marshal.Copy(rowPtr, rowBuf, 0, rowBuf.Length);
                                Buffer.BlockCopy(rowBuf, 0, bgr24, y * bw * 3, bw * 3);
                            }
                            return EncodeRawBgr24(bgr24, bw, bh, outDpiX, outDpiY, normFormat, budget);
                        }
                        if (normColor == "bw")
                        {
                            int dstStride = (bw + 7) / 8;
                            byte[] packed = new byte[dstStride * bh];
                            for (int y = 0; y < bh; y++)
                            {
                                IntPtr rowPtr = new IntPtr(bd.Scan0.ToInt64() + (long)y * bd.Stride);
                                Marshal.Copy(rowPtr, rowBuf, 0, rowBuf.Length);
                                int dstOff = y * dstStride;
                                for (int x = 0; x < bw; x++)
                                {
                                    int px = x * 3;
                                    byte lum = ClampLum(rowBuf[px + 2], rowBuf[px + 1], rowBuf[px]);
                                    if (lum >= 128)
                                    {
                                        packed[dstOff + (x >> 3)] |= (byte)(1 << (7 - (x & 7)));
                                    }
                                }
                            }
                            return EncodeRaw1bpp(packed, bw, bh, outDpiX, outDpiY, normFormat, budget);
                        }
                        byte[] gray8 = new byte[bw * bh];
                        for (int y = 0; y < bh; y++)
                        {
                            IntPtr rowPtr = new IntPtr(bd.Scan0.ToInt64() + (long)y * bd.Stride);
                            Marshal.Copy(rowPtr, rowBuf, 0, rowBuf.Length);
                            int dstOff = y * bw;
                            for (int x = 0; x < bw; x++)
                            {
                                int px = x * 3;
                                gray8[dstOff + x] = ClampLum(rowBuf[px + 2], rowBuf[px + 1], rowBuf[px]);
                            }
                        }
                        return EncodeRawGray8(gray8, bw, bh, outDpiX, outDpiY, normFormat, budget);
                    }
                    finally
                    {
                        bgrBmp.UnlockBits(bd);
                    }
                }
            }
        }
        static byte ReadPixelLum(byte[] rowBuf, int x, short bitCount, byte[] palLum)
        {
            if (bitCount == 8)
            {
                int idx = rowBuf[x];
                return (palLum != null && idx < palLum.Length) ? palLum[idx] : (byte)idx;
            }
            if (bitCount == 1)
            {
                int idx = (rowBuf[x >> 3] >> (7 - (x & 7))) & 1;
                return (palLum != null && idx < palLum.Length) ? palLum[idx] : (byte)(idx == 0 ? 0 : 255);
            }
            if (bitCount == 4)
            {
                byte packed = rowBuf[x >> 1];
                int idx = ((x & 1) == 0) ? ((packed >> 4) & 0x0F) : (packed & 0x0F);
                return (palLum != null && idx < palLum.Length) ? palLum[idx] : (byte)(idx * 17);
            }
            if (bitCount == 24)
            {
                int px = x * 3;
                return ClampLum(rowBuf[px + 2], rowBuf[px + 1], rowBuf[px]);
            }
            int px32 = x * 4;
            return ClampLum(rowBuf[px32 + 2], rowBuf[px32 + 1], rowBuf[px32]);
        }

        static byte[] DecodeBiRgbTo1bpp(long pixelsBase, int srcStride, int width, int height, short bitCount, bool bottomUp, byte[] palLum)
        {
            int dstStride = (width + 7) / 8;
            byte[] dst = new byte[dstStride * height];
            byte[] rowBuf = new byte[srcStride];
            int trailingMask = (width & 7) == 0 ? 0xFF : (0xFF << (8 - (width & 7))) & 0xFF;

            for (int y = 0; y < height; y++)
            {
                int srcRow = bottomUp ? (height - 1 - y) : y;
                Marshal.Copy(new IntPtr(pixelsBase + (long)srcRow * srcStride), rowBuf, 0, srcStride);
                int dstOff = y * dstStride;

                if (bitCount == 1)
                {
                    bool invert = palLum != null && palLum.Length >= 2 && palLum[0] > palLum[1];
                    if (!invert)
                    {
                        Buffer.BlockCopy(rowBuf, 0, dst, dstOff, dstStride);
                    }
                    else
                    {
                        for (int b = 0; b < dstStride; b++) dst[dstOff + b] = (byte)(~rowBuf[b]);
                    }
                    dst[dstOff + dstStride - 1] &= (byte)trailingMask;
                }
                else
                {
                    for (int x = 0; x < width; x++)
                    {
                        if (ReadPixelLum(rowBuf, x, bitCount, palLum) >= 128)
                        {
                            dst[dstOff + (x >> 3)] |= (byte)(1 << (7 - (x & 7)));
                        }
                    }
                }
            }
            return dst;
        }

        static byte[] DecodeBiRgbToGray8(long pixelsBase, int srcStride, int width, int height, short bitCount, bool bottomUp, byte[] palLum)
        {
            byte[] dst = new byte[width * height];
            byte[] rowBuf = new byte[srcStride];
            for (int y = 0; y < height; y++)
            {
                int srcRow = bottomUp ? (height - 1 - y) : y;
                Marshal.Copy(new IntPtr(pixelsBase + (long)srcRow * srcStride), rowBuf, 0, srcStride);
                int dstOff = y * width;
                for (int x = 0; x < width; x++)
                {
                    dst[dstOff + x] = ReadPixelLum(rowBuf, x, bitCount, palLum);
                }
            }
            return dst;
        }

        static byte[] DecodeBiRgbToBgr24(long pixelsBase, int srcStride, int width, int height, short bitCount, bool bottomUp, byte[] palB, byte[] palG, byte[] palR)
        {
            int dstStride = width * 3;
            byte[] dst = new byte[dstStride * height];
            byte[] rowBuf = new byte[srcStride];
            for (int y = 0; y < height; y++)
            {
                int srcRow = bottomUp ? (height - 1 - y) : y;
                Marshal.Copy(new IntPtr(pixelsBase + (long)srcRow * srcStride), rowBuf, 0, srcStride);
                int dstOff = y * dstStride;

                if (bitCount == 24)
                {
                    Buffer.BlockCopy(rowBuf, 0, dst, dstOff, dstStride);
                }
                else if (bitCount == 32)
                {
                    for (int x = 0; x < width; x++)
                    {
                        int sp = x * 4;
                        int dp = dstOff + x * 3;
                        dst[dp] = rowBuf[sp];
                        dst[dp + 1] = rowBuf[sp + 1];
                        dst[dp + 2] = rowBuf[sp + 2];
                    }
                }
                else
                {
                    for (int x = 0; x < width; x++)
                    {
                        int idx;
                        if (bitCount == 8) idx = rowBuf[x];
                        else if (bitCount == 4)
                        {
                            byte packed = rowBuf[x >> 1];
                            idx = ((x & 1) == 0) ? ((packed >> 4) & 0x0F) : (packed & 0x0F);
                        }
                        else idx = (rowBuf[x >> 3] >> (7 - (x & 7))) & 1;

                        int dp = dstOff + x * 3;
                        if (palB != null && idx < palB.Length)
                        {
                            dst[dp] = palB[idx];
                            dst[dp + 1] = palG[idx];
                            dst[dp + 2] = palR[idx];
                        }
                        else
                        {
                            byte fallback = bitCount == 1 ? (byte)(idx == 0 ? 0 : 255) : (bitCount == 4 ? (byte)(idx * 17) : (byte)idx);
                            dst[dp] = fallback;
                            dst[dp + 1] = fallback;
                            dst[dp + 2] = fallback;
                        }
                    }
                }
            }
            return dst;
        }

        public static EncodedPageResult EncodeRaw1bpp(
            byte[] packed1bpp,
            int width,
            int height,
            float dpiX,
            float dpiY,
            string formatMode,
            PageCompressionBudget budget)
        {
            ValidateDimensions(width, height);
            int stride = (width + 7) / 8;
            if (packed1bpp == null || packed1bpp.Length < stride * height)
                throw new ArgumentException("1-bpp pixel buffer is smaller than width/height require.");

            float safeDpiX = SafeDpi(dpiX, 300);
            float safeDpiY = SafeDpi(dpiY, 300);
            string normFormat = string.IsNullOrEmpty(formatMode) ? "auto" : formatMode.Trim().ToLowerInvariant();

            if (normFormat == "jpeg")
            {
                byte[] gray8 = new byte[width * height];
                for (int y = 0; y < height; y++)
                {
                    int srcOff = y * stride;
                    int dstOff = y * width;
                    for (int x = 0; x < width; x++)
                    {
                        int bit = (packed1bpp[srcOff + (x >> 3)] >> (7 - (x & 7))) & 1;
                        gray8[dstOff + x] = bit == 0 ? (byte)0 : (byte)255;
                    }
                }
                return EncodeGray8JpegWithBudget(gray8, width, height, safeDpiX, safeDpiY, budget, false);
            }

            // Normalize unused trailing bits in every row to 0 for clean deterministic PNG output.
            byte[] normalized = packed1bpp;
            int remBits = width & 7;
            if (remBits != 0)
            {
                byte mask = (byte)((0xFF << (8 - remBits)) & 0xFF);
                normalized = new byte[stride * height];
                Buffer.BlockCopy(packed1bpp, 0, normalized, 0, normalized.Length);
                for (int y = 0; y < height; y++)
                {
                    normalized[y * stride + stride - 1] &= mask;
                }
            }

            byte[] pngBytes = EncodePng(normalized, width, height, stride, 1, 0, safeDpiX, safeDpiY);
            return new EncodedPageResult
            {
                Bytes = pngBytes,
                MimeType = "image/png",
                Extension = ".png",
                Encoding = "png-1bpp",
                Quality = 0,
                Components = 1,
                BitsPerComponent = 1,
                Width = width,
                Height = height,
                DpiX = safeDpiX,
                DpiY = safeDpiY,
                CompressionAttempts = 1,
                Sha256 = ComputeSha256Hex(pngBytes)
            };
        }

        public static EncodedPageResult EncodeRawGray8(
            byte[] gray8,
            int width,
            int height,
            float dpiX,
            float dpiY,
            string formatMode,
            PageCompressionBudget budget)
        {
            ValidateDimensions(width, height);
            if (gray8 == null || gray8.Length < width * height)
                throw new ArgumentException("Gray8 pixel buffer is smaller than width/height require.");

            float safeDpiX = SafeDpi(dpiX, 300);
            float safeDpiY = SafeDpi(dpiY, 300);
            string normFormat = string.IsNullOrEmpty(formatMode) ? "auto" : formatMode.Trim().ToLowerInvariant();

            if (normFormat == "png")
            {
                byte[] pngBytes = EncodePng(gray8, width, height, width, 8, 0, safeDpiX, safeDpiY);
                return new EncodedPageResult
                {
                    Bytes = pngBytes,
                    MimeType = "image/png",
                    Extension = ".png",
                    Encoding = "png-gray8",
                    Quality = 0,
                    Components = 1,
                    BitsPerComponent = 8,
                    Width = width,
                    Height = height,
                    DpiX = safeDpiX,
                    DpiY = safeDpiY,
                    CompressionAttempts = 1,
                    Sha256 = ComputeSha256Hex(pngBytes)
                };
            }

            return EncodeGray8JpegWithBudget(gray8, width, height, safeDpiX, safeDpiY, budget, normFormat == "auto");
        }

        public static EncodedPageResult EncodeRawBgr24(
            byte[] bgr24,
            int width,
            int height,
            float dpiX,
            float dpiY,
            string formatMode,
            PageCompressionBudget budget)
        {
            ValidateDimensions(width, height);
            int stride = checked(width * 3);
            if (bgr24 == null || bgr24.Length < stride * height)
                throw new ArgumentException("Bgr24 pixel buffer is smaller than width/height require.");

            float safeDpiX = SafeDpi(dpiX, 300);
            float safeDpiY = SafeDpi(dpiY, 300);
            string normFormat = string.IsNullOrEmpty(formatMode) ? "auto" : formatMode.Trim().ToLowerInvariant();

            if (normFormat == "png")
            {
                // PNG ColorType=2 requires RGB byte order (swap B and R).
                byte[] rgb24 = new byte[stride * height];
                for (int i = 0; i < rgb24.Length; i += 3)
                {
                    rgb24[i] = bgr24[i + 2];
                    rgb24[i + 1] = bgr24[i + 1];
                    rgb24[i + 2] = bgr24[i];
                }
                byte[] pngBytes = EncodePng(rgb24, width, height, stride, 8, 2, safeDpiX, safeDpiY);
                return new EncodedPageResult
                {
                    Bytes = pngBytes,
                    MimeType = "image/png",
                    Extension = ".png",
                    Encoding = "png-rgb24",
                    Quality = 0,
                    Components = 3,
                    BitsPerComponent = 8,
                    Width = width,
                    Height = height,
                    DpiX = safeDpiX,
                    DpiY = safeDpiY,
                    CompressionAttempts = 1,
                    Sha256 = ComputeSha256Hex(pngBytes)
                };
            }

            int[] ladder = GetAdaptiveLadder(budget, false);
            long softCap = ComputeSoftCap(budget);
            long maxTotal = GetMaxTotalBytes(budget);
            long accumulated = GetAccumulatedBytes(budget);

            byte[] bestBytes = null;
            int bestQuality = ladder[0];
            int attempts = 0;

            for (int i = 0; i < ladder.Length; i++)
            {
                int q = ladder[i];
                if (q == 75) q = 76;
                byte[] rawJpeg = EncodeWicJpeg(bgr24, width, height, stride, PixelFormats.Bgr24, safeDpiX, safeDpiY, q);
                byte[] optJpeg = OptimizeBaselineJpegHuffman(rawJpeg);
                attempts++;
                bestBytes = optJpeg;
                bestQuality = q;
                if (optJpeg.LongLength <= softCap && accumulated + optJpeg.LongLength <= maxTotal)
                {
                    break;
                }
            }

            return new EncodedPageResult
            {
                Bytes = bestBytes,
                MimeType = "image/jpeg",
                Extension = ".jpg",
                Encoding = "jpeg-rgb",
                Quality = bestQuality,
                Components = 3,
                BitsPerComponent = 8,
                Width = width,
                Height = height,
                DpiX = safeDpiX,
                DpiY = safeDpiY,
                CompressionAttempts = attempts,
                Sha256 = ComputeSha256Hex(bestBytes)
            };
        }

        static void ValidateDimensions(int width, int height)
        {
            if (width <= 0 || (long)width > MaxDibDimension || height <= 0 || (long)height > MaxDibDimension)
                throw new ArgumentException("Image dimensions are outside safe limits (1..16384).");
            long rgbaBytes = checked((long)width * (long)height * 4L);
            if (rgbaBytes <= 0L || rgbaBytes > MaxDecodedRgbaBytes)
                throw new ArgumentException("Decoded image exceeds 64 MiB RGBA pixel budget.");
        }

        static long GetMaxTotalBytes(PageCompressionBudget budget)
        {
            return (budget != null && budget.MaxTotalBytes > 0L) ? budget.MaxTotalBytes : DefaultMaxTotalBytes;
        }

        static long GetAccumulatedBytes(PageCompressionBudget budget)
        {
            return (budget != null && budget.AccumulatedBytes > 0L) ? budget.AccumulatedBytes : 0L;
        }

        static long ComputeSoftCap(PageCompressionBudget budget)
        {
            int maxPages = (budget != null && budget.MaxPages > 0) ? budget.MaxPages : 1;
            int pageIndex = (budget != null && budget.PageIndex > 0) ? budget.PageIndex : 1;
            long maxTotal = GetMaxTotalBytes(budget);
            long accumulated = GetAccumulatedBytes(budget);
            int remainingPages = Math.Max(1, maxPages - (pageIndex - 1));
            long remainingSafe = Math.Max(0L, maxTotal - accumulated);
            return (long)((remainingSafe / (double)remainingPages) * 1.15);
        }

        static int[] GetAdaptiveLadder(PageCompressionBudget budget, bool isGray)
        {
            if (budget != null && budget.ExplicitJpegQuality > 0)
            {
                int clamped = budget.ExplicitJpegQuality;
                if (clamped < 60) clamped = 60;
                if (clamped > 95) clamped = 95;
                if (clamped == 75) clamped = 76;
                return new int[] { clamped };
            }

            int maxPages = (budget != null && budget.MaxPages > 0) ? budget.MaxPages : 1;
            if (isGray)
            {
                return maxPages <= 10 ? new int[] { 80, 76, 70 } : new int[] { 76, 70 };
            }
            return maxPages <= 10 ? new int[] { 82, 78, 74 } : new int[] { 78, 74 };
        }

        static bool IsCleanLowNoiseGray8(byte[] gray8, int width, int height)
        {
            if (width <= 1 || height <= 0) return false;
            int stepX = width >= 16 ? 4 : 1;
            int stepY = height >= 16 ? 4 : 1;
            long samples = 0L;
            long binaryCount = 0L;
            long horizDiffSum = 0L;
            long horizPairs = 0L;

            for (int y = 0; y < height; y += stepY)
            {
                int rowOff = y * width;
                for (int x = 0; x < width; x += stepX)
                {
                    byte p = gray8[rowOff + x];
                    samples++;
                    if (p == 0 || p == 255) binaryCount++;
                    if (x > 0)
                    {
                        int prev = gray8[rowOff + x - 1];
                        int diff = p - prev;
                        horizDiffSum += diff < 0 ? -diff : diff;
                        horizPairs++;
                    }
                }
            }
            if (samples == 0L || horizPairs == 0L) return false;
            double binaryRatio = binaryCount / (double)samples;
            double avgDiff = horizDiffSum / (double)horizPairs;
            return binaryRatio >= 0.90 && avgDiff < 1.0;
        }

        static EncodedPageResult EncodeGray8JpegWithBudget(
            byte[] gray8,
            int width,
            int height,
            float dpiX,
            float dpiY,
            PageCompressionBudget budget,
            bool allowCleanPngShortcut)
        {
            int[] ladder = GetAdaptiveLadder(budget, true);
            long softCap = ComputeSoftCap(budget);
            long maxTotal = GetMaxTotalBytes(budget);
            long accumulated = GetAccumulatedBytes(budget);

            byte[] bestBytes = null;
            int bestQuality = ladder[0];
            int attempts = 0;

            for (int i = 0; i < ladder.Length; i++)
            {
                int q = ladder[i];
                if (q == 75) q = 76;
                byte[] rawJpeg = EncodeWicJpeg(gray8, width, height, width, PixelFormats.Gray8, dpiX, dpiY, q);
                byte[] optJpeg = OptimizeBaselineJpegHuffman(rawJpeg);
                attempts++;
                bestBytes = optJpeg;
                bestQuality = q;
                if (optJpeg.LongLength <= softCap && accumulated + optJpeg.LongLength <= maxTotal)
                {
                    break;
                }
            }

            if (allowCleanPngShortcut && IsCleanLowNoiseGray8(gray8, width, height))
            {
                byte[] pngBytes = EncodePng(gray8, width, height, width, 8, 0, dpiX, dpiY);
                if (pngBytes.LongLength < bestBytes.LongLength)
                {
                    return new EncodedPageResult
                    {
                        Bytes = pngBytes,
                        MimeType = "image/png",
                        Extension = ".png",
                        Encoding = "png-gray8",
                        Quality = 0,
                        Components = 1,
                        BitsPerComponent = 8,
                        Width = width,
                        Height = height,
                        DpiX = dpiX,
                        DpiY = dpiY,
                        CompressionAttempts = attempts,
                        Sha256 = ComputeSha256Hex(pngBytes)
                    };
                }
            }

            return new EncodedPageResult
            {
                Bytes = bestBytes,
                MimeType = "image/jpeg",
                Extension = ".jpg",
                Encoding = "jpeg-gray8",
                Quality = bestQuality,
                Components = 1,
                BitsPerComponent = 8,
                Width = width,
                Height = height,
                DpiX = dpiX,
                DpiY = dpiY,
                CompressionAttempts = attempts,
                Sha256 = ComputeSha256Hex(bestBytes)
            };
        }

        static byte[] EncodeWicJpeg(
            byte[] pixels,
            int width,
            int height,
            int stride,
            System.Windows.Media.PixelFormat pixelFormat,
            float dpiX,
            float dpiY,
            int quality)
        {
            int effectiveQuality = quality;
            // CRITICAL .NET Framework 4.x WPF bug: QualityLevel = 75 leaves WIC ImageQuality unset and encodes at Q=90.
            if (effectiveQuality == 75) effectiveQuality = 76;
            if (effectiveQuality < 1) effectiveQuality = 1;
            if (effectiveQuality > 100) effectiveQuality = 100;

            double safeDpiX = SafeDpi(dpiX, 300);
            double safeDpiY = SafeDpi(dpiY, 300);

            BitmapSource source = BitmapSource.Create(width, height, safeDpiX, safeDpiY, pixelFormat, null, pixels, stride);
            source.Freeze();

            JpegBitmapEncoder encoder = new JpegBitmapEncoder();
            encoder.QualityLevel = effectiveQuality;
            encoder.Frames.Add(BitmapFrame.Create(source));

            using (MemoryStream ms = new MemoryStream())
            {
                encoder.Save(ms);
                return ms.ToArray();
            }
        }

        static byte[] CompressPngZlibStream(byte[] rawPixels, int height, int rowBytes, byte filterType)
        {
            using (MemoryStream ms = new MemoryStream())
            {
                // zlib header: CMF=0x78 (deflate, 32 KiB window), FLG=0x9C (default level, check mod 31 == 0)
                ms.WriteByte(0x78);
                ms.WriteByte(0x9C);

                uint adler = 1u;
                byte[] filterRow = new byte[1 + rowBytes];
                filterRow[0] = filterType;

                using (DeflateStream deflate = new DeflateStream(ms, CompressionLevel.Optimal, true))
                {
                    for (int y = 0; y < height; y++)
                    {
                        int curOff = y * rowBytes;
                        if (filterType == 0 || y == 0)
                        {
                            Buffer.BlockCopy(rawPixels, curOff, filterRow, 1, rowBytes);
                        }
                        else
                        {
                            int prevOff = (y - 1) * rowBytes;
                            for (int x = 0; x < rowBytes; x++)
                            {
                                filterRow[1 + x] = (byte)(rawPixels[curOff + x] - rawPixels[prevOff + x]);
                            }
                        }
                        deflate.Write(filterRow, 0, filterRow.Length);
                        adler = UpdateAdler32(adler, filterRow, 0, filterRow.Length);
                    }
                }

                WriteBE32(ms, adler);
                return ms.ToArray();
            }
        }

        static byte[] EncodePng(byte[] rawPixels, int width, int height, int rowBytes, byte bitDepth, byte colorType, float dpiX, float dpiY)
        {
            byte[] zlibNone = CompressPngZlibStream(rawPixels, height, rowBytes, 0);
            byte[] zlibUp = CompressPngZlibStream(rawPixels, height, rowBytes, 2);
            byte[] chosenIdat = zlibUp.Length < zlibNone.Length ? zlibUp : zlibNone;

            byte[] ihdr = new byte[13];
            WriteBE32(ihdr, 0, (uint)width);
            WriteBE32(ihdr, 4, (uint)height);
            ihdr[8] = bitDepth;
            ihdr[9] = colorType;
            ihdr[10] = 0; // compression: deflate
            ihdr[11] = 0; // filter: adaptive
            ihdr[12] = 0; // interlace: none

            uint ppuX = (uint)Math.Max(1.0, Math.Round(dpiX / 0.0254));
            uint ppuY = (uint)Math.Max(1.0, Math.Round(dpiY / 0.0254));
            byte[] phys = new byte[9];
            WriteBE32(phys, 0, ppuX);
            WriteBE32(phys, 4, ppuY);
            phys[8] = 1; // meter

            using (MemoryStream ms = new MemoryStream(64 + chosenIdat.Length))
            {
                ms.Write(PngSignature, 0, PngSignature.Length);
                WritePngChunk(ms, "IHDR", ihdr);
                WritePngChunk(ms, "pHYs", phys);
                WritePngChunk(ms, "IDAT", chosenIdat);
                WritePngChunk(ms, "IEND", null);
                return ms.ToArray();
            }
        }
        // --- Pure-C# ISO/IEC 10918-1 Annex K.2 optimal Huffman re-encoder for baseline SOF0 JPEGs ---

        sealed class JpegSegment
        {
            public byte Marker;
            public int Start;
            public int Length;
        }

        sealed class JpegComponent
        {
            public byte Id;
            public int HSamp;
            public int VSamp;
            public int DcTableId;
            public int AcTableId;
        }

        sealed class HuffDecodeTable
        {
            public int[] MinCode = new int[17];
            public int[] MaxCode = new int[17];
            public int[] ValPtr = new int[17];
            public byte[] HuffVal;

            public bool Build(byte[] bits, byte[] huffVal)
            {
                if (bits == null || bits.Length != 17 || huffVal == null) return false;
                HuffVal = huffVal;
                int code = 0;
                int idx = 0;
                for (int len = 1; len <= 16; len++)
                {
                    int count = bits[len];
                    if (count == 0)
                    {
                        MaxCode[len] = -1;
                    }
                    else
                    {
                        if (idx + count > huffVal.Length) return false;
                        ValPtr[len] = idx;
                        MinCode[len] = code;
                        code += count;
                        MaxCode[len] = code - 1;
                        idx += count;
                    }
                    code <<= 1;
                    if (code > (1 << (len + 1))) return false;
                }
                return idx == huffVal.Length;
            }
        }

        sealed class HuffEncodeTable
        {
            public byte[] Bits = new byte[17];
            public byte[] HuffVal;
            public int[] Codes = new int[256];
            public byte[] Sizes = new byte[256];
        }

        sealed class JpegBitReader
        {
            readonly byte[] _buf;
            int _pos;
            readonly int _end;
            int _bitBuf;
            int _bitCount;
            bool _hitMarker;
            public bool Error;

            public JpegBitReader(byte[] buf, int start, int end)
            {
                _buf = buf;
                _pos = start;
                _end = end;
            }

            public int ReadBit()
            {
                if (_bitCount == 0)
                {
                    if (_hitMarker || _pos >= _end) { Error = true; return 0; }
                    int b = _buf[_pos++];
                    if (b == 0xFF)
                    {
                        if (_pos >= _end) { Error = true; return 0; }
                        int next = _buf[_pos++];
                        if (next != 0x00) { _pos -= 2; _hitMarker = true; Error = true; return 0; }
                    }
                    _bitBuf = b;
                    _bitCount = 8;
                }
                _bitCount--;
                return (_bitBuf >> _bitCount) & 1;
            }

            public int ReadBits(int count)
            {
                int val = 0;
                for (int i = 0; i < count; i++)
                {
                    int bit = ReadBit();
                    if (Error) return 0;
                    val = (val << 1) | bit;
                }
                return val;
            }

            public int DecodeHuffman(HuffDecodeTable table)
            {
                int code = 0;
                for (int len = 1; len <= 16; len++)
                {
                    int bit = ReadBit();
                    if (Error) return -1;
                    code = (code << 1) | bit;
                    if (code <= table.MaxCode[len])
                    {
                        int ptr = table.ValPtr[len] + (code - table.MinCode[len]);
                        if (ptr < 0 || ptr >= table.HuffVal.Length) { Error = true; return -1; }
                        return table.HuffVal[ptr];
                    }
                }
                Error = true;
                return -1;
            }

            public bool EndsAtEoi()
            {
                if (Error) return false;
                int p = _pos;
                while (p + 1 < _end && _buf[p] == 0xFF && _buf[p + 1] == 0xFF) p++;
                return p + 1 < _end && _buf[p] == 0xFF && _buf[p + 1] == 0xD9;
            }
        }

        sealed class JpegBitWriter
        {
            readonly MemoryStream _ms;
            int _bitBuf;
            int _bitCount;

            public JpegBitWriter(MemoryStream ms) { _ms = ms; }

            public void WriteBits(int bits, int count)
            {
                for (int i = count - 1; i >= 0; i--)
                {
                    _bitBuf = (_bitBuf << 1) | ((bits >> i) & 1);
                    _bitCount++;
                    if (_bitCount == 8)
                    {
                        FlushByte((byte)(_bitBuf & 0xFF));
                        _bitBuf = 0;
                        _bitCount = 0;
                    }
                }
            }

            void FlushByte(byte b)
            {
                _ms.WriteByte(b);
                if (b == 0xFF) _ms.WriteByte(0x00);
            }

            public void FlushFinalOnePadding()
            {
                if (_bitCount > 0)
                {
                    int pad = 8 - _bitCount;
                    int finalByte = ((_bitBuf << pad) | ((1 << pad) - 1)) & 0xFF;
                    FlushByte((byte)finalByte);
                    _bitBuf = 0;
                    _bitCount = 0;
                }
            }
        }

        struct SymFreq
        {
            public byte Symbol;
            public long Freq;
        }

        static HuffEncodeTable BuildOptimalHuffmanTable(long[] freq)
        {
            List<SymFreq> active = new List<SymFreq>();
            for (int i = 0; i < 256; i++)
            {
                if (freq[i] > 0L)
                {
                    SymFreq sf = new SymFreq();
                    sf.Symbol = (byte)i;
                    sf.Freq = freq[i];
                    active.Add(sf);
                }
            }
            if (active.Count == 0) return null;

            // Annex K.2 Fig. K.1: phantom symbol 256 (freq=1) reserves the all-1s prefix.
            long[] workFreq = new long[257];
            int[] codeSize = new int[257];
            int[] others = new int[257];
            for (int i = 0; i < 257; i++) others[i] = -1;
            for (int i = 0; i < active.Count; i++) workFreq[active[i].Symbol] = active[i].Freq;
            workFreq[256] = 1L;

            while (true)
            {
                int v1 = -1;
                long min1 = long.MaxValue;
                for (int i = 0; i < 257; i++)
                {
                    if (workFreq[i] > 0L && workFreq[i] < min1) { min1 = workFreq[i]; v1 = i; }
                }
                if (v1 < 0) return null;
                int v2 = -1;
                long min2 = long.MaxValue;
                for (int i = 0; i < 257; i++)
                {
                    if (i != v1 && workFreq[i] > 0L && workFreq[i] < min2) { min2 = workFreq[i]; v2 = i; }
                }
                if (v2 < 0) break;

                workFreq[v1] += workFreq[v2];
                workFreq[v2] = 0L;
                codeSize[v1]++;
                while (others[v1] != -1) { v1 = others[v1]; codeSize[v1]++; }
                others[v1] = v2;
                codeSize[v2]++;
                while (others[v2] != -1) { v2 = others[v2]; codeSize[v2]++; }
            }

            // Fig. K.2 Count_BITS & Fig. K.3 Adjust_BITS to <= 16 bits.
            int[] bits = new int[33];
            for (int i = 0; i < 257; i++)
            {
                int cs = codeSize[i];
                if (cs > 0) { if (cs > 32) return null; bits[cs]++; }
            }
            for (int i = 32; i > 16; i--)
            {
                while (bits[i] > 0)
                {
                    int j = i - 2;
                    while (j >= 1 && bits[j] == 0) j--;
                    if (j < 1) return null;
                    bits[i] -= 2;
                    bits[i - 1] += 1;
                    bits[j + 1] += 2;
                    bits[j] -= 1;
                }
            }
            int longest = 16;
            while (longest > 0 && bits[longest] == 0) longest--;
            if (longest <= 0) return null;
            bits[longest] -= 1; // remove phantom symbol

            int totalCodes = 0;
            for (int i = 1; i <= 16; i++)
            {
                if (bits[i] < 0 || bits[i] > 255) return null;
                totalCodes += bits[i];
            }
            if (totalCodes != active.Count) return null;

            // Sort real active symbols descending by frequency so adjusted bits[] matches strictly.
            active.Sort(delegate(SymFreq a, SymFreq b)
            {
                int cmp = b.Freq.CompareTo(a.Freq);
                return cmp != 0 ? cmp : a.Symbol.CompareTo(b.Symbol);
            });

            HuffEncodeTable table = new HuffEncodeTable();
            table.HuffVal = new byte[active.Count];
            for (int i = 1; i <= 16; i++) table.Bits[i] = (byte)bits[i];
            for (int i = 0; i < active.Count; i++) table.HuffVal[i] = active[i].Symbol;

            int code = 0;
            int idx = 0;
            for (int len = 1; len <= 16; len++)
            {
                int count = table.Bits[len];
                for (int k = 0; k < count; k++)
                {
                    if (code >= (1 << len) - 1) return null;
                    byte sym = table.HuffVal[idx++];
                    table.Codes[sym] = code;
                    table.Sizes[sym] = (byte)len;
                    code++;
                }
                code <<= 1;
            }
            return idx == active.Count ? table : null;
        }

        public static byte[] OptimizeBaselineJpegHuffman(byte[] src)
        {
            if (src == null || src.Length < 16 || src[0] != 0xFF || src[1] != 0xD8) return src;
            try
            {
                List<JpegSegment> preserved = new List<JpegSegment>();
                HuffDecodeTable[] dcDecode = new HuffDecodeTable[4];
                HuffDecodeTable[] acDecode = new HuffDecodeTable[4];
                JpegComponent[] sofComps = null;
                int[] scanCompIdx = null;
                int width = 0, height = 0, sosStart = -1, sosLen = -1, scanStart = -1;

                int pos = 2;
                while (pos < src.Length)
                {
                    if (src[pos] != 0xFF) return src;
                    while (pos < src.Length && src[pos] == 0xFF) pos++;
                    if (pos >= src.Length) return src;
                    byte marker = src[pos++];
                    if (marker == 0x00 || marker == 0xD8 || marker == 0xD9 || marker == 0xDD) return src;
                    if (pos + 2 > src.Length) return src;
                    int segLen = ReadBE16(src, pos);
                    if (segLen < 2 || pos + segLen > src.Length) return src;

                    if (marker == 0xC4)
                    {
                        int p = pos + 2;
                        int segEnd = pos + segLen;
                        while (p < segEnd)
                        {
                            if (p + 17 > segEnd) return src;
                            int tcTh = src[p++];
                            int tc = (tcTh >> 4) & 0x0F;
                            int th = tcTh & 0x0F;
                            if ((tc != 0 && tc != 1) || th > 3) return src;
                            byte[] bits = new byte[17];
                            int symCount = 0;
                            for (int i = 1; i <= 16; i++) { bits[i] = src[p++]; symCount += bits[i]; }
                            if (p + symCount > segEnd) return src;
                            byte[] vals = new byte[symCount];
                            Buffer.BlockCopy(src, p, vals, 0, symCount);
                            p += symCount;
                            HuffDecodeTable dt = new HuffDecodeTable();
                            if (!dt.Build(bits, vals)) return src;
                            if (tc == 0) dcDecode[th] = dt; else acDecode[th] = dt;
                        }
                    }
                    else if (marker == 0xC0)
                    {
                        if (sofComps != null || segLen < 8 || src[pos + 2] != 8) return src;
                        height = ReadBE16(src, pos + 3);
                        width = ReadBE16(src, pos + 5);
                        int nf = src[pos + 7];
                        if (width <= 0 || height <= 0 || (nf != 1 && nf != 3) || segLen != 8 + nf * 3) return src;
                        sofComps = new JpegComponent[nf];
                        for (int c = 0; c < nf; c++)
                        {
                            int cp = pos + 8 + c * 3;
                            int hv = src[cp + 1];
                            int h = (hv >> 4) & 0x0F;
                            int v = hv & 0x0F;
                            if (h < 1 || h > 2 || v < 1 || v > 2) return src;
                            JpegComponent jc = new JpegComponent();
                            jc.Id = src[cp]; jc.HSamp = h; jc.VSamp = v;
                            sofComps[c] = jc;
                        }
                        JpegSegment seg = new JpegSegment();
                        seg.Marker = marker; seg.Start = pos; seg.Length = segLen;
                        preserved.Add(seg);
                    }
                    else if (marker == 0xDB || (marker >= 0xE0 && marker <= 0xEF) || marker == 0xFE)
                    {
                        JpegSegment seg = new JpegSegment();
                        seg.Marker = marker; seg.Start = pos; seg.Length = segLen;
                        preserved.Add(seg);
                    }
                    else if (marker == 0xDA)
                    {
                        if (sofComps == null || segLen < 6) return src;
                        int ns = src[pos + 2];
                        if (ns != sofComps.Length || segLen != 6 + ns * 2) return src;
                        scanCompIdx = new int[ns];
                        for (int i = 0; i < ns; i++)
                        {
                            byte cid = src[pos + 3 + i * 2];
                            byte tdTa = src[pos + 4 + i * 2];
                            int td = (tdTa >> 4) & 0x0F;
                            int ta = tdTa & 0x0F;
                            if (td > 3 || ta > 3) return src;
                            int found = -1;
                            for (int c = 0; c < sofComps.Length; c++) if (sofComps[c].Id == cid) { found = c; break; }
                            if (found < 0 || dcDecode[td] == null || acDecode[ta] == null) return src;
                            sofComps[found].DcTableId = td;
                            sofComps[found].AcTableId = ta;
                            scanCompIdx[i] = found;
                        }
                        if (src[pos + 3 + ns * 2] != 0 || src[pos + 4 + ns * 2] != 63 || src[pos + 5 + ns * 2] != 0) return src;
                        sosStart = pos; sosLen = segLen; scanStart = pos + segLen;
                        break;
                    }
                    else return src;
                    pos += segLen;
                }

                if (scanStart < 0 || scanStart >= src.Length || sofComps == null || scanCompIdx == null) return src;
                int maxH = 1, maxV = 1;
                for (int c = 0; c < sofComps.Length; c++)
                {
                    if (sofComps[c].HSamp > maxH) maxH = sofComps[c].HSamp;
                    if (sofComps[c].VSamp > maxV) maxV = sofComps[c].VSamp;
                }
                int nsTotal = scanCompIdx.Length;
                int mcusX = nsTotal == 1 ? (width + 7) / 8 : (width + maxH * 8 - 1) / (maxH * 8);
                int mcusY = nsTotal == 1 ? (height + 7) / 8 : (height + maxV * 8 - 1) / (maxV * 8);
                int totalMcus = checked(mcusX * mcusY);

                long[][] dcFreq = new long[4][];
                long[][] acFreq = new long[4][];
                bool[] dcUsed = new bool[4];
                bool[] acUsed = new bool[4];
                for (int i = 0; i < nsTotal; i++)
                {
                    JpegComponent jc = sofComps[scanCompIdx[i]];
                    dcUsed[jc.DcTableId] = true;
                    acUsed[jc.AcTableId] = true;
                    if (dcFreq[jc.DcTableId] == null) dcFreq[jc.DcTableId] = new long[256];
                    if (acFreq[jc.AcTableId] == null) acFreq[jc.AcTableId] = new long[256];
                }

                // Pass 1: count symbol frequencies directly from entropy scan (zero DCT block buffering).
                JpegBitReader r1 = new JpegBitReader(src, scanStart, src.Length);
                for (int mcu = 0; mcu < totalMcus; mcu++)
                {
                    for (int i = 0; i < nsTotal; i++)
                    {
                        JpegComponent jc = sofComps[scanCompIdx[i]];
                        int blocks = nsTotal == 1 ? 1 : (jc.HSamp * jc.VSamp);
                        HuffDecodeTable dcDt = dcDecode[jc.DcTableId];
                        HuffDecodeTable acDt = acDecode[jc.AcTableId];
                        long[] dF = dcFreq[jc.DcTableId];
                        long[] aF = acFreq[jc.AcTableId];
                        for (int b = 0; b < blocks; b++)
                        {
                            int sDc = r1.DecodeHuffman(dcDt);
                            if (r1.Error || sDc < 0 || sDc > 11) return src;
                            dF[sDc]++;
                            if (sDc > 0) { r1.ReadBits(sDc); if (r1.Error) return src; }
                            int k = 1;
                            while (k < 64)
                            {
                                int rs = r1.DecodeHuffman(acDt);
                                if (r1.Error || rs < 0 || rs > 255) return src;
                                aF[rs]++;
                                int r = (rs >> 4) & 0x0F, s = rs & 0x0F;
                                if (s == 0)
                                {
                                    if (r == 0) break;
                                    if (r == 15) { k += 16; if (k > 64) return src; continue; }
                                    return src;
                                }
                                if (s > 10) return src;
                                k += r;
                                if (k >= 64) return src;
                                r1.ReadBits(s);
                                if (r1.Error) return src;
                                k++;
                            }
                        }
                    }
                }
                if (!r1.EndsAtEoi()) return src;

                HuffEncodeTable[] dcEnc = new HuffEncodeTable[4];
                HuffEncodeTable[] acEnc = new HuffEncodeTable[4];
                for (int t = 0; t < 4; t++)
                {
                    if (dcUsed[t]) { dcEnc[t] = BuildOptimalHuffmanTable(dcFreq[t]); if (dcEnc[t] == null) return src; }
                    if (acUsed[t]) { acEnc[t] = BuildOptimalHuffmanTable(acFreq[t]); if (acEnc[t] == null) return src; }
                }

                // Pass 2: emit bit-exact symbols and magnitude bits with optimal Huffman codes.
                using (MemoryStream outMs = new MemoryStream(src.Length))
                {
                    outMs.WriteByte(0xFF); outMs.WriteByte(0xD8);
                    for (int i = 0; i < preserved.Count; i++)
                    {
                        JpegSegment seg = preserved[i];
                        outMs.WriteByte(0xFF); outMs.WriteByte(seg.Marker);
                        outMs.Write(src, seg.Start, seg.Length);
                    }
                    for (int t = 0; t < 4; t++)
                    {
                        if (dcEnc[t] != null) WriteDhtSegment(outMs, 0, t, dcEnc[t]);
                        if (acEnc[t] != null) WriteDhtSegment(outMs, 1, t, acEnc[t]);
                    }
                    outMs.WriteByte(0xFF); outMs.WriteByte(0xDA);
                    outMs.Write(src, sosStart, sosLen);

                    JpegBitReader r2 = new JpegBitReader(src, scanStart, src.Length);
                    JpegBitWriter w = new JpegBitWriter(outMs);
                    for (int mcu = 0; mcu < totalMcus; mcu++)
                    {
                        for (int i = 0; i < nsTotal; i++)
                        {
                            JpegComponent jc = sofComps[scanCompIdx[i]];
                            int blocks = nsTotal == 1 ? 1 : (jc.HSamp * jc.VSamp);
                            HuffDecodeTable dcDt = dcDecode[jc.DcTableId];
                            HuffDecodeTable acDt = acDecode[jc.AcTableId];
                            HuffEncodeTable dcEt = dcEnc[jc.DcTableId];
                            HuffEncodeTable acEt = acEnc[jc.AcTableId];
                            for (int b = 0; b < blocks; b++)
                            {
                                int sDc = r2.DecodeHuffman(dcDt);
                                if (r2.Error || sDc < 0 || sDc > 11 || dcEt.Sizes[sDc] == 0) return src;
                                w.WriteBits(dcEt.Codes[sDc], dcEt.Sizes[sDc]);
                                if (sDc > 0) { int ex = r2.ReadBits(sDc); if (r2.Error) return src; w.WriteBits(ex, sDc); }
                                int k = 1;
                                while (k < 64)
                                {
                                    int rs = r2.DecodeHuffman(acDt);
                                    if (r2.Error || rs < 0 || rs > 255 || acEt.Sizes[rs] == 0) return src;
                                    w.WriteBits(acEt.Codes[rs], acEt.Sizes[rs]);
                                    int r = (rs >> 4) & 0x0F, s = rs & 0x0F;
                                    if (s == 0)
                                    {
                                        if (r == 0) break;
                                        if (r == 15) { k += 16; if (k > 64) return src; continue; }
                                        return src;
                                    }
                                    if (s > 10) return src;
                                    k += r;
                                    if (k >= 64) return src;
                                    int ex = r2.ReadBits(s);
                                    if (r2.Error) return src;
                                    w.WriteBits(ex, s);
                                    k++;
                                }
                            }
                        }
                    }
                    if (!r2.EndsAtEoi()) return src;
                    w.FlushFinalOnePadding();
                    outMs.WriteByte(0xFF); outMs.WriteByte(0xD9);
                    byte[] optimized = outMs.ToArray();
                    return optimized.Length < src.Length ? optimized : src;
                }
            }
            catch
            {
                return src;
            }
        }

        static void WriteDhtSegment(MemoryStream ms, int tc, int th, HuffEncodeTable table)
        {
            int segLen = 2 + 1 + 16 + table.HuffVal.Length;
            ms.WriteByte(0xFF); ms.WriteByte(0xC4);
            ms.WriteByte((byte)((segLen >> 8) & 0xFF));
            ms.WriteByte((byte)(segLen & 0xFF));
            ms.WriteByte((byte)(((tc & 0x0F) << 4) | (th & 0x0F)));
            for (int i = 1; i <= 16; i++) ms.WriteByte(table.Bits[i]);
            ms.Write(table.HuffVal, 0, table.HuffVal.Length);
        }
    }
}