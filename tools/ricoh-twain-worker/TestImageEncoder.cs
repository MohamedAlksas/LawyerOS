using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Media.Imaging;

namespace DiwanTwainWorker
{
    public static class TestImageEncoder
    {
        const int A4Width = 2481;
        const int A4Height = 3507;
        const float Dpi300 = 300f;
        const long MaxTotalBytesBudget = 25600000L;
        const long MaxDocumentBytes25MiB = 26214400L;

        static readonly uint[] Crc32Table = BuildCrc32Table();

        sealed class QualityMetrics
        {
            public bool Lossless;
            public double PsnrDb;
            public double EdgePsnrDb;
            public double LocalContrastRatio;
            public double Ssim;
            public int MaxPixelDiff;
        }

        sealed class BenchmarkRow
        {
            public string Category;
            public string Variant;
            public bool IsColor;
            public int Width;
            public int Height;
            public float DpiX;
            public float DpiY;
            public long RawBytes;
            public long BaselinePngBytes;
            public long CompressedBytes;
            public double ReductionVsPngPct;
            public double ReductionVsRawPct;
            public string Encoding;
            public int Quality;
            public int Components;
            public int BitsPerComponent;
            public int CompressionAttempts;
            public double ElapsedMs;
            public long PeakWorkingSetBytes;
            public long GcTotalMemoryBytes;
            public QualityMetrics Metrics;
        }

        sealed class AssertionRecord
        {
            public string Name;
            public bool Passed;
            public string Detail;
        }

        sealed class PdfImageStream
        {
            public int ObjectId;
            public int Width;
            public int Height;
            public int BitsPerComponent;
            public string ColorSpace;
            public byte[] RgbBytes;
            public long CompressedFlateBytes;
            public bool MaxRgbChannelDiffZero;
            public int MaxRgbChannelDiff;
        }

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

        static uint ReadBE32(byte[] buf, int offset)
        {
            return ((uint)buf[offset] << 24)
                | ((uint)buf[offset + 1] << 16)
                | ((uint)buf[offset + 2] << 8)
                | (uint)buf[offset + 3];
        }

        static string JStr(string s)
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
                else if (c < 0x20) sb.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c);
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }

        static string JNum(double v, int digits)
        {
            if (double.IsNaN(v) || double.IsInfinity(v)) return "0";
            return Math.Round(v, digits).ToString("0." + new string('0', digits), CultureInfo.InvariantCulture);
        }

        static void AssertCheck(List<AssertionRecord> records, string name, bool passed, string detail)
        {
            AssertionRecord rec = new AssertionRecord();
            rec.Name = name;
            rec.Passed = passed;
            rec.Detail = detail;
            records.Add(rec);
            Console.WriteLine((passed ? "[PASS] " : "[FAIL] ") + name + " — " + detail);
        }

        static byte ClampLum(int r, int g, int b)
        {
            int v = (r * 299 + g * 587 + b * 114) / 1000;
            if (v < 0) return 0;
            if (v > 255) return 255;
            return (byte)v;
        }

        static byte[] BitmapToBgr24(Bitmap bmp)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            byte[] dst = new byte[w * h * 3];
            BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int rowBytes = w * 3;
                for (int y = 0; y < h; y++)
                {
                    IntPtr rowPtr = new IntPtr(bd.Scan0.ToInt64() + (long)y * bd.Stride);
                    Marshal.Copy(rowPtr, dst, y * rowBytes, rowBytes);
                }
            }
            finally
            {
                bmp.UnlockBits(bd);
            }
            return dst;
        }

        static byte[] Bgr24ToGray8(byte[] bgr24, int w, int h)
        {
            byte[] gray = new byte[w * h];
            int j = 0;
            for (int i = 0; i < gray.Length; i++)
            {
                gray[i] = ClampLum(bgr24[j + 2], bgr24[j + 1], bgr24[j]);
                j += 3;
            }
            return gray;
        }

        static byte[] Gray8ToBgr24(byte[] gray, int w, int h)
        {
            byte[] bgr = new byte[w * h * 3];
            int j = 0;
            for (int i = 0; i < gray.Length; i++)
            {
                byte g = gray[i];
                bgr[j++] = g;
                bgr[j++] = g;
                bgr[j++] = g;
            }
            return bgr;
        }

        static byte[] Rgb24ToGray8(byte[] rgb24, int w, int h)
        {
            byte[] gray = new byte[w * h];
            int j = 0;
            for (int i = 0; i < gray.Length; i++)
            {
                gray[i] = ClampLum(rgb24[j], rgb24[j + 1], rgb24[j + 2]);
                j += 3;
            }
            return gray;
        }

        static byte[] Rgb24ToBgr24(byte[] rgb24)
        {
            byte[] bgr = new byte[rgb24.Length];
            for (int i = 0; i < rgb24.Length; i += 3)
            {
                bgr[i] = rgb24[i + 2];
                bgr[i + 1] = rgb24[i + 1];
                bgr[i + 2] = rgb24[i];
            }
            return bgr;
        }

        static byte[] DecodeImageToGray8(byte[] encodedBytes, string mimeType, out int width, out int height)
        {
            using (MemoryStream ms = new MemoryStream(encodedBytes))
            {
                BitmapDecoder dec = mimeType == "image/png"
                    ? (BitmapDecoder)new PngBitmapDecoder(ms, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad)
                    : (BitmapDecoder)new JpegBitmapDecoder(ms, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                BitmapSource frame = dec.Frames[0];
                width = frame.PixelWidth;
                height = frame.PixelHeight;
                if (frame.Format == System.Windows.Media.PixelFormats.Gray8)
                {
                    byte[] g = new byte[width * height];
                    frame.CopyPixels(g, width, 0);
                    return g;
                }
                FormatConvertedBitmap conv = new FormatConvertedBitmap(frame, System.Windows.Media.PixelFormats.Gray8, null, 0);
                conv.Freeze();
                byte[] outGray = new byte[width * height];
                conv.CopyPixels(outGray, width, 0);
                return outGray;
            }
        }

        static byte[] DecodeImageToBgr24(byte[] encodedBytes, string mimeType, out int width, out int height)
        {
            using (MemoryStream ms = new MemoryStream(encodedBytes))
            {
                BitmapDecoder dec = mimeType == "image/png"
                    ? (BitmapDecoder)new PngBitmapDecoder(ms, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad)
                    : (BitmapDecoder)new JpegBitmapDecoder(ms, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                BitmapSource frame = dec.Frames[0];
                width = frame.PixelWidth;
                height = frame.PixelHeight;
                int stride = width * 3;
                if (frame.Format == System.Windows.Media.PixelFormats.Bgr24)
                {
                    byte[] b = new byte[stride * height];
                    frame.CopyPixels(b, stride, 0);
                    return b;
                }
                FormatConvertedBitmap conv = new FormatConvertedBitmap(frame, System.Windows.Media.PixelFormats.Bgr24, null, 0);
                conv.Freeze();
                byte[] outBgr = new byte[stride * height];
                conv.CopyPixels(outBgr, stride, 0);
                return outBgr;
            }
        }

        static byte[] EncodeWicRawJpeg(byte[] pixels, int width, int height, int stride, System.Windows.Media.PixelFormat format, int quality)
        {
            BitmapSource source = BitmapSource.Create(width, height, Dpi300, Dpi300, format, null, pixels, stride);
            source.Freeze();
            JpegBitmapEncoder enc = new JpegBitmapEncoder();
            enc.QualityLevel = quality;
            enc.Frames.Add(BitmapFrame.Create(source));
            using (MemoryStream ms = new MemoryStream())
            {
                enc.Save(ms);
                return ms.ToArray();
            }
        }

        static QualityMetrics ComputeMetricsGray(byte[] orig, byte[] test, int w, int h)
        {
            int n = w * h;
            double sumSq = 0.0;
            int maxDiff = 0;
            double edgeSumSq = 0.0;
            long edgeCount = 0L;

            for (int y = 0; y < h; y++)
            {
                int row = y * w;
                for (int x = 0; x < w; x++)
                {
                    int idx = row + x;
                    int d = orig[idx] - test[idx];
                    int ad = d < 0 ? -d : d;
                    if (ad > maxDiff) maxDiff = ad;
                    sumSq += (double)d * d;

                    if (x > 0 && y > 0 && x < w - 1 && y < h - 1)
                    {
                        int gx = orig[idx + 1] - orig[idx - 1];
                        int gy = orig[idx + w] - orig[idx - w];
                        if ((gx < 0 ? -gx : gx) + (gy < 0 ? -gy : gy) >= 25)
                        {
                            edgeSumSq += (double)d * d;
                            edgeCount++;
                        }
                    }
                }
            }

            double mse = sumSq / n;
            bool lossless = maxDiff == 0;
            double psnr = mse <= 0.0 ? 99.99 : 20.0 * Math.Log10(255.0 / Math.Sqrt(mse));
            double edgePsnr = edgeCount == 0L
                ? psnr
                : (edgeSumSq <= 0.0 ? 99.99 : 20.0 * Math.Log10(255.0 / Math.Sqrt(edgeSumSq / edgeCount)));

            // 8x8 block windowed SSIM and active-block local contrast preservation
            const double C1 = 6.5025;  // (0.01 * 255)^2
            const double C2 = 58.5225; // (0.03 * 255)^2
            int bxCount = w / 8;
            int byCount = h / 8;
            double ssimSum = 0.0;
            long ssimBlocks = 0L;
            double contrastRatioSum = 0.0;
            long contrastBlocks = 0L;

            for (int by = 0; by < byCount; by++)
            {
                int y0 = by * 8;
                for (int bx = 0; bx < bxCount; bx++)
                {
                    int x0 = bx * 8;
                    double sx = 0.0, sy = 0.0;
                    for (int dy = 0; dy < 8; dy++)
                    {
                        int rOff = (y0 + dy) * w + x0;
                        for (int dx = 0; dx < 8; dx++)
                        {
                            sx += orig[rOff + dx];
                            sy += test[rOff + dx];
                        }
                    }
                    double muX = sx / 64.0;
                    double muY = sy / 64.0;
                    double vx = 0.0, vy = 0.0, cov = 0.0;
                    for (int dy = 0; dy < 8; dy++)
                    {
                        int rOff = (y0 + dy) * w + x0;
                        for (int dx = 0; dx < 8; dx++)
                        {
                            double dxv = orig[rOff + dx] - muX;
                            double dyv = test[rOff + dx] - muY;
                            vx += dxv * dxv;
                            vy += dyv * dyv;
                            cov += dxv * dyv;
                        }
                    }
                    vx /= 64.0;
                    vy /= 64.0;
                    cov /= 64.0;

                    double num = (2.0 * muX * muY + C1) * (2.0 * cov + C2);
                    double den = (muX * muX + muY * muY + C1) * (vx + vy + C2);
                    ssimSum += num / den;
                    ssimBlocks++;

                    if (vx >= 25.0) // stddev >= 5.0
                    {
                        contrastRatioSum += Math.Sqrt(vy) / Math.Sqrt(vx);
                        contrastBlocks++;
                    }
                }
            }

            QualityMetrics m = new QualityMetrics();
            m.Lossless = lossless;
            m.PsnrDb = psnr;
            m.EdgePsnrDb = edgePsnr;
            m.LocalContrastRatio = contrastBlocks == 0L ? 1.0 : (contrastRatioSum / contrastBlocks);
            m.Ssim = ssimBlocks == 0L ? 1.0 : (ssimSum / ssimBlocks);
            m.MaxPixelDiff = maxDiff;
            return m;
        }

        static QualityMetrics ComputeMetricsBgr24(byte[] origBgr, byte[] testBgr, int w, int h)
        {
            byte[] og = Bgr24ToGray8(origBgr, w, h);
            byte[] tg = Bgr24ToGray8(testBgr, w, h);
            QualityMetrics qm = ComputeMetricsGray(og, tg, w, h);
            int maxDiff = 0;
            double sumSq = 0.0;
            for (int i = 0; i < origBgr.Length; i++)
            {
                int d = origBgr[i] - testBgr[i];
                int ad = d < 0 ? -d : d;
                if (ad > maxDiff) maxDiff = ad;
                sumSq += (double)d * d;
            }
            qm.MaxPixelDiff = maxDiff;
            qm.Lossless = maxDiff == 0;
            double mse = sumSq / origBgr.Length;
            qm.PsnrDb = mse <= 0.0 ? 99.99 : 20.0 * Math.Log10(255.0 / Math.Sqrt(mse));
            return qm;
        }
        static Graphics SetupArabicGraphics(Bitmap bmp)
        {
            bmp.SetResolution(Dpi300, Dpi300);
            Graphics g = Graphics.FromImage(bmp);
            g.Clear(Color.White);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            return g;
        }

        static StringFormat MakeRtlFormat()
        {
            StringFormat sf = new StringFormat(StringFormatFlags.DirectionRightToLeft);
            sf.Alignment = StringAlignment.Near;
            sf.LineAlignment = StringAlignment.Near;
            return sf;
        }

        // Pure \uXXXX Arabic legal fixtures so file encoding never alters glyph text.
        const string ArHeading = "\u0645\u062D\u0643\u0645\u0629 \u0627\u0644\u0642\u0627\u0647\u0631\u0629 \u0627\u0644\u0627\u0628\u062A\u062F\u0627\u0626\u064A\u0629 - \u062F\u0627\u0626\u0631\u0629 \u0645\u062F\u0646\u064A \u0643\u0644\u064A";
        const string ArParagraph = "\u0628\u0646\u0627\u0621\u064B \u0639\u0644\u0649 \u0637\u0644\u0628 \u0627\u0644\u0645\u062F\u0639\u064A \u0648\u0628\u0639\u062F \u0627\u0644\u0627\u0637\u0644\u0627\u0639 \u0639\u0644\u0649 \u0627\u0644\u0645\u0633\u062A\u0646\u062F\u0627\u062A \u0627\u0644\u0645\u0642\u062F\u0645\u0629 \u0641\u064A \u0627\u0644\u062F\u0639\u0648\u0649 \u0648\u0645\u0630\u0643\u0631\u0629 \u0627\u0644\u062F\u0641\u0627\u0639 \u0648\u062D\u0627\u0641\u0638\u0629 \u0627\u0644\u0645\u0633\u062A\u0646\u062F\u0627\u062A\u060C \u062A\u0642\u0631\u0631 \u062A\u0623\u062C\u064A\u0644 \u0627\u0644\u0646\u0638\u0631 \u0644\u0625\u0639\u0644\u0627\u0646 \u0627\u0644\u062E\u0635\u0645 \u0648\u062A\u0642\u062F\u064A\u0645 \u0623\u0635\u0644 \u0627\u0644\u0639\u0642\u062F.";
        const string ArSmallLine = "\u0645\u0644\u062D\u0648\u0638\u0629 \u0642\u0627\u0646\u0648\u0646\u064A\u0629: \u064A\u062C\u0628 \u0645\u0631\u0627\u062C\u0639\u0629 \u0627\u0644\u0646\u0642\u0627\u0637 \u0648\u0627\u0644\u062A\u0634\u0643\u064A\u0644 \u0628\u060C \u062A\u060C \u062B\u060C \u062C\u060C \u062E\u060C \u0630\u060C \u0632\u060C \u0634\u060C \u0636\u060C \u0638\u060C \u063A\u060C \u0641\u060C \u0642\u060C \u0646\u060C \u064A \u0641\u064A \u0627\u0644\u062E\u0637 \u0627\u0644\u0635\u063A\u064A\u0631.";
        const string ArNumeralsLine = "\u0627\u0644\u0645\u0628\u0644\u063A: \u0661\u0662\u0665,\u0664\u0665\u0660.\u0667\u0665 \u062C.\u0645 | Western: 125,450.75 EGP | \u0631\u0642\u0645 \u0627\u0644\u0625\u064A\u0635\u0627\u0644: \u0669\u0668\u0667\u0666\u0665\u0664 / 987654";
        const string ArCaseLine = "\u0631\u0642\u0645 \u0627\u0644\u0642\u0636\u064A\u0629: Case No. 4821/2026 - \u062C\u0644\u0633\u0629 2026-12-29 | Appeal 119/2026-CAI | \u0642\u064A\u062F \u062C\u062F\u0648\u0644 35/A";
        const string ArStampText = "\u062E\u062A\u0645 \u062A\u062C\u0631\u064A\u0628\u064A - \u0645\u0643\u062A\u0628 \u062F\u064A\u0648\u0627\u0646";
        const string ArBannerText = "\u0646\u0633\u062E\u0629 \u0631\u0633\u0645\u064A\u0629 \u0644\u0644\u0645\u0631\u0627\u062C\u0639\u0629 \u0627\u0644\u062F\u0627\u062E\u0644\u064A\u0629";

        static byte[] RenderSyntheticCategory(string category, int variantSeed, out bool isColor, out Rectangle previewCrop)
        {
            isColor = (category == "synthetic_colored_stamps" || category == "handwritten_annotations" || category == "mixed_photo_and_text");
            previewCrop = new Rectangle(1100, 320, 420, 260);

            using (Bitmap bmp = new Bitmap(A4Width, A4Height, PixelFormat.Format24bppRgb))
            using (Graphics g = SetupArabicGraphics(bmp))
            using (StringFormat rtl = MakeRtlFormat())
            {
                if (category == "dense_arabic_legal_text")
                {
                    using (Font hFont = new Font("Tahoma", 18f, FontStyle.Bold))
                    using (Font bFont = new Font("Tahoma", 11f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(20, 20, 20)))
                    using (Pen rule = new Pen(Color.FromArgb(50, 50, 50), 2f))
                    {
                        g.DrawString(ArHeading + " (" + variantSeed + ")", hFont, ink, new RectangleF(140, 120, 2200, 90), rtl);
                        g.DrawLine(rule, 140, 210, 2340, 210);
                        float y = 240f;
                        for (int p = 0; p < 22; p++)
                        {
                            string line = "[" + (p + 1 + variantSeed) + "] " + ArParagraph;
                            g.DrawString(line, bFont, ink, new RectangleF(140, y, 2200, 130), rtl);
                            y += 140f;
                        }
                    }
                    previewCrop = new Rectangle(1380, 240, 420, 260);
                }
                else if (category == "small_arabic_fonts")
                {
                    using (Font f7 = new Font("Tahoma", 7f, FontStyle.Regular))
                    using (Font f8 = new Font("Arial", 8f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(25, 25, 25)))
                    {
                        float y = 140f;
                        for (int i = 0; i < 42; i++)
                        {
                            Font f = (i % 2 == 0) ? f7 : f8;
                            g.DrawString((i + 1) + ". " + ArSmallLine, f, ink, new RectangleF(150, y, 2180, 62), rtl);
                            y += 75f;
                        }
                    }
                    previewCrop = new Rectangle(1760, 140, 420, 220);
                }
                else if (category == "arabic_western_numerals")
                {
                    using (Font hFont = new Font("Tahoma", 14f, FontStyle.Bold))
                    using (Font bFont = new Font("Tahoma", 10.5f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(20, 20, 20)))
                    {
                        g.DrawString(ArHeading, hFont, ink, new RectangleF(140, 120, 2200, 80), rtl);
                        float y = 240f;
                        for (int i = 0; i < 28; i++)
                        {
                            string row = (i + 1) + ") " + ArNumeralsLine + " | #" + (10000 + i * 37 + variantSeed);
                            g.DrawString(row, bFont, ink, new RectangleF(140, y, 2200, 80), rtl);
                            y += 108f;
                        }
                    }
                }
                else if (category == "case_numbers_and_dates")
                {
                    using (Font f = new Font("Arial", 10f, FontStyle.Regular))
                    using (Font fb = new Font("Tahoma", 11f, FontStyle.Bold))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(22, 22, 22)))
                    {
                        g.DrawString(ArHeading, fb, ink, new RectangleF(140, 120, 2200, 80), rtl);
                        float y = 240f;
                        for (int i = 0; i < 28; i++)
                        {
                            g.DrawString(ArCaseLine + " [Ref " + (i + variantSeed) + "]", f, ink, new RectangleF(140, y, 2200, 75), rtl);
                            y += 108f;
                        }
                    }
                }
                else if (category == "faint_grayscale_text")
                {
                    using (Font f = new Font("Tahoma", 10f, FontStyle.Regular))
                    using (Font h = new Font("Tahoma", 14f, FontStyle.Regular))
                    using (SolidBrush faint1 = new SolidBrush(Color.FromArgb(165, 165, 165)))
                    using (SolidBrush faint2 = new SolidBrush(Color.FromArgb(190, 190, 190)))
                    using (Pen pencil = new Pen(Color.FromArgb(175, 175, 175), 1.5f))
                    {
                        g.DrawString(ArHeading, h, faint1, new RectangleF(140, 140, 2200, 90), rtl);
                        float y = 260f;
                        for (int i = 0; i < 22; i++)
                        {
                            g.DrawString((i + 1) + ". " + ArParagraph, f, (i % 2 == 0) ? faint1 : faint2, new RectangleF(140, y, 2200, 120), rtl);
                            g.DrawLine(pencil, 220, y + 95, 2260, y + 95);
                            y += 135f;
                        }
                    }
                    previewCrop = new Rectangle(1740, 260, 420, 260);
                }
                else if (category == "thin_table_borders")
                {
                    using (Pen p1 = new Pen(Color.FromArgb(40, 40, 40), 1f))
                    using (Pen p2 = new Pen(Color.FromArgb(20, 20, 20), 2f))
                    using (Font f = new Font("Tahoma", 9f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(25, 25, 25)))
                    {
                        int left = 140, top = 160, width = 2200, rowH = 95, rows = 31;
                        int[] cols = new int[] { 0, 320, 740, 1180, 1680, 2200 };
                        g.DrawRectangle(p2, left, top, width, rows * rowH);
                        for (int r = 1; r < rows; r++)
                        {
                            g.DrawLine((r == 1 ? p2 : p1), left, top + r * rowH, left + width, top + r * rowH);
                        }
                        for (int c = 1; c < cols.Length - 1; c++)
                        {
                            g.DrawLine(p1, left + cols[c], top, left + cols[c], top + rows * rowH);
                        }
                        for (int r = 0; r < rows; r++)
                        {
                            int ry = top + r * rowH + 22;
                            g.DrawString((r + variantSeed) + "/2026", f, ink, left + cols[0] + 24, ry);
                            g.DrawString((1000 + r * 53) + ".50 EGP", f, ink, left + cols[1] + 24, ry);
                            g.DrawString("2026-12-" + ((r % 28) + 1).ToString("00"), f, ink, left + cols[2] + 24, ry);
                            g.DrawString(ArSmallLine.Substring(0, 24), f, ink, new RectangleF(left + cols[3] + 10, ry - 4, 470, 60), rtl);
                            g.DrawString((r % 3 == 0) ? "PAID" : "PENDING", f, ink, left + cols[4] + 24, ry);
                        }
                    }
                    previewCrop = new Rectangle(120, 150, 440, 280);
                }
                else if (category == "synthetic_signatures")
                {
                    using (Font f = new Font("Tahoma", 10f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(30, 30, 30)))
                    using (Pen sigDark = new Pen(Color.FromArgb(18, 18, 18), 3f))
                    using (Pen sigThin = new Pen(Color.FromArgb(55, 55, 55), 1.5f))
                    using (Pen baselinePen = new Pen(Color.FromArgb(130, 130, 130), 1f))
                    {
                        g.DrawString(ArHeading, f, ink, new RectangleF(140, 120, 2200, 70), rtl);
                        g.DrawString(ArParagraph, f, ink, new RectangleF(140, 220, 2200, 140), rtl);
                        sigDark.StartCap = LineCap.Round; sigDark.EndCap = LineCap.Round;
                        for (int s = 0; s < 5; s++)
                        {
                            int baseY = 650 + s * 520;
                            g.DrawLine(baselinePen, 400, baseY + 140, 2000, baseY + 140);
                            Point[] curve = new Point[9];
                            for (int k = 0; k < 9; k++)
                            {
                                curve[k] = new Point(520 + k * 145, baseY + (int)(Math.Sin(k * 1.1 + s + variantSeed) * 85));
                            }
                            g.DrawCurve(s % 2 == 0 ? sigDark : sigThin, curve, 0.65f);
                            g.DrawBezier(sigDark, 680, baseY + 60, 900, baseY - 120, 1280, baseY + 190, 1680, baseY + 10);
                        }
                    }
                    previewCrop = new Rectangle(620, 560, 480, 280);
                }
                else if (category == "synthetic_colored_stamps")
                {
                    using (Font f = new Font("Tahoma", 11f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(20, 20, 20)))
                    {
                        g.DrawString(ArHeading, f, ink, new RectangleF(140, 120, 2200, 70), rtl);
                        for (int i = 0; i < 8; i++)
                        {
                            g.DrawString(ArParagraph, f, ink, new RectangleF(140, 220 + i * 145, 2200, 120), rtl);
                        }
                    }
                    Color[] stampColors = new Color[] { Color.FromArgb(185, 28, 28), Color.FromArgb(29, 78, 216), Color.FromArgb(21, 128, 61) };
                    for (int idx = 0; idx < 3; idx++)
                    {
                        Color sc = stampColors[idx];
                        int cx = 560 + idx * 660;
                        int cy = 1950 + (idx % 2) * 180;
                        using (Pen sp = new Pen(sc, 8f))
                        using (Pen spInner = new Pen(sc, 3f))
                        using (SolidBrush sb = new SolidBrush(sc))
                        using (Font sf = new Font("Tahoma", 10f, FontStyle.Bold))
                        {
                            g.DrawEllipse(sp, cx - 220, cy - 220, 440, 440);
                            g.DrawEllipse(spInner, cx - 180, cy - 180, 360, 360);
                            g.DrawString(ArStampText, sf, sb, new RectangleF(cx - 165, cy - 40, 330, 90), rtl);
                            g.DrawString("NO. " + (402 + idx + variantSeed), sf, sb, cx - 80, cy + 50);
                        }
                    }
                    previewCrop = new Rectangle(320, 1710, 480, 480);
                }
                else if (category == "handwritten_annotations")
                {
                    using (Font f = new Font("Tahoma", 10.5f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(25, 25, 25)))
                    {
                        for (int i = 0; i < 18; i++)
                        {
                            g.DrawString(ArParagraph, f, ink, new RectangleF(140, 180 + i * 165, 2200, 120), rtl);
                        }
                    }
                    using (Pen bluePen = new Pen(Color.FromArgb(24, 70, 180), 4f))
                    using (Pen redPen = new Pen(Color.FromArgb(190, 35, 35), 3f))
                    using (SolidBrush yellowHl = new SolidBrush(Color.FromArgb(90, 250, 204, 21)))
                    {
                        g.FillRectangle(yellowHl, 1200, 500, 980, 62);
                        g.FillRectangle(yellowHl, 900, 1480, 1220, 62);
                        g.DrawLine(redPen, 300, 900, 1980, 740);
                        g.DrawBezier(bluePen, 220, 1200, 600, 1080, 1200, 1340, 1850, 1140);
                        g.DrawEllipse(redPen, 1500, 1980, 520, 190);
                    }
                    previewCrop = new Rectangle(1150, 440, 520, 320);
                }
                else if (category == "mixed_photo_and_text")
                {
                    using (Font h = new Font("Tahoma", 16f, FontStyle.Bold))
                    using (Font f = new Font("Tahoma", 10.5f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(20, 20, 20)))
                    using (Pen borderPen = new Pen(Color.Black, 3f))
                    {
                        g.DrawString(ArHeading, h, ink, new RectangleF(140, 120, 2200, 90), rtl);
                        Rectangle photoRect = new Rectangle(180, 260, 2120, 1380);
                        using (LinearGradientBrush lg = new LinearGradientBrush(photoRect, Color.FromArgb(30, 64, 175), Color.FromArgb(234, 179, 8), 32f))
                        {
                            g.FillRectangle(lg, photoRect);
                        }
                        Random rng = new Random(1337 + variantSeed);
                        for (int i = 0; i < 65; i++)
                        {
                            Color c = Color.FromArgb(120, rng.Next(256), rng.Next(256), rng.Next(256));
                            using (SolidBrush cb = new SolidBrush(c))
                            {
                                g.FillEllipse(cb, photoRect.X + rng.Next(photoRect.Width - 220), photoRect.Y + rng.Next(photoRect.Height - 220), 80 + rng.Next(240), 80 + rng.Next(240));
                            }
                        }
                        g.DrawRectangle(borderPen, photoRect);
                        for (int p = 0; p < 10; p++)
                        {
                            g.DrawString((p + 1) + ". " + ArParagraph, f, ink, new RectangleF(140, 1740 + p * 155, 2200, 125), rtl);
                        }
                    }
                    previewCrop = new Rectangle(1500, 1480, 500, 380);
                }
                else if (category == "light_and_dark_backgrounds")
                {
                    using (SolidBrush lightBg = new SolidBrush(Color.FromArgb(236, 236, 236)))
                    using (SolidBrush midBg = new SolidBrush(Color.FromArgb(212, 212, 212)))
                    using (SolidBrush darkBanner = new SolidBrush(Color.FromArgb(36, 36, 36)))
                    using (SolidBrush darkInk = new SolidBrush(Color.FromArgb(18, 18, 18)))
                    using (SolidBrush lightInk = new SolidBrush(Color.FromArgb(245, 245, 245)))
                    using (Font h = new Font("Tahoma", 18f, FontStyle.Bold))
                    using (Font f = new Font("Tahoma", 11f, FontStyle.Regular))
                    {
                        g.FillRectangle(darkBanner, 120, 120, 2240, 240);
                        g.DrawString(ArBannerText, h, lightInk, new RectangleF(180, 195, 2120, 90), rtl);
                        g.FillRectangle(lightBg, 120, 440, 2240, 1300);
                        for (int i = 0; i < 8; i++)
                        {
                            g.DrawString(ArParagraph, f, darkInk, new RectangleF(180, 490 + i * 150, 2120, 120), rtl);
                        }
                        g.FillRectangle(midBg, 120, 1840, 2240, 900);
                        for (int i = 0; i < 5; i++)
                        {
                            g.DrawString(ArNumeralsLine, f, darkInk, new RectangleF(180, 1910 + i * 155, 2120, 90), rtl);
                        }
                        g.FillRectangle(darkBanner, 120, 2860, 2240, 320);
                        g.DrawString(ArCaseLine, f, lightInk, new RectangleF(180, 2980, 2120, 90), rtl);
                    }
                }
                else if (category == "noisy_scanned_paper")
                {
                    using (Font h = new Font("Tahoma", 16f, FontStyle.Bold))
                    using (Font f = new Font("Tahoma", 10.5f, FontStyle.Regular))
                    using (SolidBrush ink = new SolidBrush(Color.FromArgb(28, 28, 28)))
                    {
                        g.Clear(Color.FromArgb(247, 247, 247));
                        g.DrawString(ArHeading, h, ink, new RectangleF(140, 120, 2200, 90), rtl);
                        for (int i = 0; i < 20; i++)
                        {
                            g.DrawString((i + 1) + ". " + ArParagraph, f, ink, new RectangleF(140, 240 + i * 150, 2200, 120), rtl);
                        }
                    }
                    byte[] rawBgr = BitmapToBgr24(bmp);
                    byte[] gray = Bgr24ToGray8(rawBgr, A4Width, A4Height);
                    uint seed = 0x5A172026u + (uint)variantSeed;
                    for (int i = 0; i < gray.Length; i++)
                    {
                        seed = seed * 1664525u + 1013904223u;
                        int noise = (int)((seed >> 24) % 13) - 6;
                        int v = gray[i] + noise;
                        if (v < 0) v = 0;
                        if (v > 255) v = 255;
                        gray[i] = (byte)v;
                    }
                    previewCrop = new Rectangle(1740, 240, 420, 260);
                    return gray;
                }
                else if (category == "blank_and_nearly_blank")
                {
                    g.Clear(Color.White);
                    using (SolidBrush mark = new SolidBrush(Color.FromArgb(200, 200, 200)))
                    using (Pen speckPen = new Pen(Color.FromArgb(215, 215, 215), 1f))
                    {
                        g.FillEllipse(mark, A4Width - 90, 48, 12, 12);
                        g.DrawLine(speckPen, 80, A4Height - 80, 130, A4Height - 80);
                    }
                }

                byte[] bgr = BitmapToBgr24(bmp);
                return isColor ? bgr : Bgr24ToGray8(bgr, A4Width, A4Height);
            }
        }

        static byte[] BuildSynthetic1bppPage(int width, int height)
        {
            int stride = (width + 7) / 8;
            byte[] packed = new byte[stride * height];
            for (int i = 0; i < packed.Length; i++) packed[i] = 0xFF; // all white

            using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format24bppRgb))
            using (Graphics g = SetupArabicGraphics(bmp))
            using (StringFormat rtl = MakeRtlFormat())
            using (Font h = new Font("Tahoma", 16f, FontStyle.Bold))
            using (Font f = new Font("Tahoma", 10f, FontStyle.Regular))
            using (SolidBrush ink = new SolidBrush(Color.Black))
            {
                g.TextRenderingHint = TextRenderingHint.SingleBitPerPixelGridFit;
                g.DrawString(ArHeading, h, ink, new RectangleF(140, 120, 2200, 90), rtl);
                for (int i = 0; i < 24; i++)
                {
                    g.DrawString((i + 1) + ". " + ArParagraph, f, ink, new RectangleF(140, 240 + i * 130, 2200, 110), rtl);
                }
                byte[] bgr = BitmapToBgr24(bmp);
                int bgrIdx = 0;
                for (int y = 0; y < height; y++)
                {
                    int rowOff = y * stride;
                    for (int x = 0; x < width; x++)
                    {
                        byte lum = ClampLum(bgr[bgrIdx + 2], bgr[bgrIdx + 1], bgr[bgrIdx]);
                        bgrIdx += 3;
                        if (lum < 128)
                        {
                            packed[rowOff + (x >> 3)] &= (byte)(~(1 << (7 - (x & 7))));
                        }
                    }
                }
            }
            return packed;
        }

        static void SaveComparisonPreviewPng(
            string outPath,
            byte[] origPixels,
            byte[] decPixels,
            int fullWidth,
            int fullHeight,
            bool isColor,
            Rectangle crop,
            int zoomPct)
        {
            int scale = zoomPct / 100;
            int cx = Math.Max(0, Math.Min(fullWidth - 16, crop.X));
            int cy = Math.Max(0, Math.Min(fullHeight - 16, crop.Y));
            int cw = Math.Min(crop.Width, fullWidth - cx);
            int ch = Math.Min(crop.Height, fullHeight - cy);
            // Keep 400% preview files crisp yet compact so visual inspection is easy
            if (zoomPct >= 400) { cw = Math.Min(cw, 220); ch = Math.Min(ch, 160); }
            else if (zoomPct >= 200) { cw = Math.Min(cw, 320); ch = Math.Min(ch, 220); }

            int halfW = cw * scale;
            int divider = 4;
            int outW = halfW * 2 + divider;
            int outH = ch * scale;
            int stride = outW * 3;
            byte[] outBgr = new byte[stride * outH];

            for (int y = 0; y < outH; y++)
            {
                int sy = cy + (y / scale);
                int dstRow = y * stride;
                for (int x = 0; x < halfW; x++)
                {
                    int sx = cx + (x / scale);
                    int srcIdx = sy * fullWidth + sx;
                    int ld = dstRow + x * 3;
                    int rd = dstRow + (halfW + divider + x) * 3;
                    if (isColor)
                    {
                        int cIdx = srcIdx * 3;
                        outBgr[ld] = origPixels[cIdx]; outBgr[ld + 1] = origPixels[cIdx + 1]; outBgr[ld + 2] = origPixels[cIdx + 2];
                        outBgr[rd] = decPixels[cIdx]; outBgr[rd + 1] = decPixels[cIdx + 1]; outBgr[rd + 2] = decPixels[cIdx + 2];
                    }
                    else
                    {
                        byte og = origPixels[srcIdx];
                        byte dg = decPixels[srcIdx];
                        outBgr[ld] = og; outBgr[ld + 1] = og; outBgr[ld + 2] = og;
                        outBgr[rd] = dg; outBgr[rd + 1] = dg; outBgr[rd + 2] = dg;
                    }
                }
                for (int dx = 0; dx < divider; dx++)
                {
                    int dd = dstRow + (halfW + dx) * 3;
                    outBgr[dd] = 40; outBgr[dd + 1] = 40; outBgr[dd + 2] = 220; // red vertical separator
                }
            }

            BitmapSource src = BitmapSource.Create(outW, outH, 96, 96, System.Windows.Media.PixelFormats.Bgr24, null, outBgr, stride);
            src.Freeze();
            PngBitmapEncoder enc = new PngBitmapEncoder();
            enc.Frames.Add(BitmapFrame.Create(src));
            using (FileStream fs = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                enc.Save(fs);
            }
        }
        static bool ValidatePngStructure(byte[] png, out int width, out int height, out byte bitDepth, out byte colorType, out bool hasPhys, out uint physX, out uint physY, out string error)
        {
            width = 0; height = 0; bitDepth = 0; colorType = 255; hasPhys = false; physX = 0; physY = 0; error = null;
            if (png == null || png.Length < 33) { error = "PNG too short"; return false; }
            byte[] sig = new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
            for (int i = 0; i < 8; i++) if (png[i] != sig[i]) { error = "Invalid PNG signature"; return false; }

            int pos = 8;
            bool sawIhdr = false;
            bool sawIend = false;
            while (pos + 12 <= png.Length)
            {
                uint len = ReadBE32(png, pos);
                if (pos + 12L + len > png.Length) { error = "Truncated PNG chunk"; return false; }
                string chunkType = Encoding.ASCII.GetString(png, pos + 4, 4);
                uint crc = UpdateCrc32(0xFFFFFFFFu, png, pos + 4, 4 + (int)len) ^ 0xFFFFFFFFu;
                uint expectedCrc = ReadBE32(png, pos + 8 + (int)len);
                if (crc != expectedCrc) { error = "CRC mismatch in chunk " + chunkType; return false; }

                int dataPos = pos + 8;
                if (chunkType == "IHDR")
                {
                    if (len != 13) { error = "Bad IHDR length"; return false; }
                    width = (int)ReadBE32(png, dataPos);
                    height = (int)ReadBE32(png, dataPos + 4);
                    bitDepth = png[dataPos + 8];
                    colorType = png[dataPos + 9];
                    sawIhdr = true;
                }
                else if (chunkType == "pHYs" && len == 9)
                {
                    physX = ReadBE32(png, dataPos);
                    physY = ReadBE32(png, dataPos + 4);
                    hasPhys = (png[dataPos + 8] == 1);
                }
                else if (chunkType == "IEND")
                {
                    sawIend = true;
                    pos += 12 + (int)len;
                    break;
                }
                pos += 12 + (int)len;
            }
            if (!sawIhdr || !sawIend) { error = "Missing IHDR or IEND"; return false; }
            return true;
        }

        static byte[] BuildInverted1bppDib(int width, int height, bool topDown, byte[,] isBlack)
        {
            int stride = ((((width * 1) + 31) / 32) * 4);
            byte[] dib = new byte[40 + 8 + stride * height];
            Array.Copy(BitConverter.GetBytes(40), 0, dib, 0, 4);
            Array.Copy(BitConverter.GetBytes(width), 0, dib, 4, 4);
            Array.Copy(BitConverter.GetBytes(topDown ? -height : height), 0, dib, 8, 4);
            Array.Copy(BitConverter.GetBytes((short)1), 0, dib, 12, 2); // planes
            Array.Copy(BitConverter.GetBytes((short)1), 0, dib, 14, 2); // bitCount
            Array.Copy(BitConverter.GetBytes(0), 0, dib, 16, 4); // BI_RGB
            Array.Copy(BitConverter.GetBytes(11811), 0, dib, 24, 4); // 300 dpi
            Array.Copy(BitConverter.GetBytes(11811), 0, dib, 28, 4);
            Array.Copy(BitConverter.GetBytes(2), 0, dib, 32, 4); // biClrUsed
            // Inverted palette: [0] = white (255,255,255), [1] = black (0,0,0)
            dib[40] = 255; dib[41] = 255; dib[42] = 255; dib[43] = 0;
            dib[44] = 0; dib[45] = 0; dib[46] = 0; dib[47] = 0;

            int pixBase = 48;
            for (int y = 0; y < height; y++)
            {
                int srcRow = topDown ? y : (height - 1 - y);
                for (int x = 0; x < width; x++)
                {
                    if (isBlack[y, x] != 0)
                    {
                        dib[pixBase + srcRow * stride + (x >> 3)] |= (byte)(1 << (7 - (x & 7)));
                    }
                }
            }
            return dib;
        }

        static bool VerifyDibRejection(string name, int biSize, int width, int height, short bitCount, ulong claimedGlobalBytes, byte[] backing, List<AssertionRecord> checks)
        {
            Array.Copy(BitConverter.GetBytes(biSize), 0, backing, 0, 4);
            Array.Copy(BitConverter.GetBytes(width), 0, backing, 4, 4);
            Array.Copy(BitConverter.GetBytes(height), 0, backing, 8, 4);
            Array.Copy(BitConverter.GetBytes((short)1), 0, backing, 12, 2);
            Array.Copy(BitConverter.GetBytes(bitCount), 0, backing, 14, 2);
            IntPtr ptr = Marshal.AllocHGlobal(backing.Length);
            try
            {
                Marshal.Copy(backing, 0, ptr, backing.Length);
                try
                {
                    DocumentImageEncoder.EncodeDib(ptr, claimedGlobalBytes, "gray", "auto", 300, null);
                    AssertCheck(checks, "dib_reject_" + name, false, "Unexpectedly accepted corrupt/oversized DIB");
                    return false;
                }
                catch (InvalidOperationException ex)
                {
                    AssertCheck(checks, "dib_reject_" + name, true, ex.Message);
                    return true;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        static byte[] InflateZlib(byte[] zlibBytes)
        {
            if (zlibBytes == null || zlibBytes.Length < 6) throw new InvalidDataException("Zlib stream too short.");
            using (MemoryStream ms = new MemoryStream(zlibBytes, 2, zlibBytes.Length - 6))
            using (DeflateStream ds = new DeflateStream(ms, CompressionMode.Decompress))
            using (MemoryStream outMs = new MemoryStream())
            {
                byte[] buf = new byte[65536];
                int n;
                while ((n = ds.Read(buf, 0, buf.Length)) > 0)
                {
                    outMs.Write(buf, 0, n);
                }
                return outMs.ToArray();
            }
        }

        static byte Paeth(byte a, byte b, byte c)
        {
            int p = a + b - c;
            int pa = Math.Abs(p - a);
            int pb = Math.Abs(p - b);
            int pc = Math.Abs(p - c);
            if (pa <= pb && pa <= pc) return a;
            if (pb <= pc) return b;
            return c;
        }

        static byte[] UnfilterPngRows(byte[] raw, int width, int height, int bpp)
        {
            int rowBytes = width * bpp;
            int expected = height * (1 + rowBytes);
            if (raw.Length != expected) throw new InvalidDataException("Unexpected filtered row size.");
            byte[] outBuf = new byte[height * rowBytes];
            for (int y = 0; y < height; y++)
            {
                int srcStart = y * (1 + rowBytes);
                int dstStart = y * rowBytes;
                byte filter = raw[srcStart];
                for (int i = 0; i < rowBytes; i++)
                {
                    byte x = raw[srcStart + 1 + i];
                    byte a = i >= bpp ? outBuf[dstStart + i - bpp] : (byte)0;
                    byte b = y > 0 ? outBuf[dstStart - rowBytes + i] : (byte)0;
                    byte c = (y > 0 && i >= bpp) ? outBuf[dstStart - rowBytes + i - bpp] : (byte)0;
                    if (filter == 0) outBuf[dstStart + i] = x;
                    else if (filter == 1) outBuf[dstStart + i] = (byte)(x + a);
                    else if (filter == 2) outBuf[dstStart + i] = (byte)(x + b);
                    else if (filter == 3) outBuf[dstStart + i] = (byte)(x + ((a + b) / 2));
                    else if (filter == 4) outBuf[dstStart + i] = (byte)(x + Paeth(a, b, c));
                    else throw new InvalidDataException("Unsupported PNG filter in PDF stream: " + filter);
                }
            }
            return outBuf;
        }

        static int ResolvePdfInt(string latin1, Dictionary<int, int> scalarInts, string header, string key)
        {
            Match mInd = Regex.Match(header, "/" + key + "\\s+(\\d+)\\s+0\\s+R");
            if (mInd.Success)
            {
                int refId = int.Parse(mInd.Groups[1].Value, CultureInfo.InvariantCulture);
                int val;
                if (scalarInts.TryGetValue(refId, out val)) return val;
            }
            Match mDir = Regex.Match(header, "/" + key + "\\s+(\\d+)");
            if (mDir.Success) return int.Parse(mDir.Groups[1].Value, CultureInfo.InvariantCulture);
            return -1;
        }

        static List<PdfImageStream> ExtractAdf3RgbStreamsReadOnly(string pdfPath)
        {
            byte[] pdfBytes = File.ReadAllBytes(pdfPath);
            string latin1 = Encoding.GetEncoding(28591).GetString(pdfBytes);

            // Cache scalar integer indirect objects (e.g. "6 0 obj\n12345\nendobj") for indirect /Length.
            Dictionary<int, int> scalarInts = new Dictionary<int, int>();
            foreach (Match sm in Regex.Matches(latin1, "(?m)^(\\d+)\\s+0\\s+obj\\s*(\\d+)\\s*endobj"))
            {
                int oid = int.Parse(sm.Groups[1].Value, CultureInfo.InvariantCulture);
                int oval = int.Parse(sm.Groups[2].Value, CultureInfo.InvariantCulture);
                scalarInts[oid] = oval;
            }

            List<PdfImageStream> images = new List<PdfImageStream>();
            foreach (Match om in Regex.Matches(latin1, "(\\d+)\\s+0\\s+obj\\s*<<([\\s\\S]*?)>>\\s*stream\\r?\\n"))
            {
                string header = om.Groups[2].Value;
                if (header.IndexOf("/Subtype", StringComparison.Ordinal) < 0 || header.IndexOf("/Image", StringComparison.Ordinal) < 0)
                    continue;
                if (header.IndexOf("/FlateDecode", StringComparison.Ordinal) < 0 || header.IndexOf("/DeviceRGB", StringComparison.Ordinal) < 0)
                    continue;

                int objId = int.Parse(om.Groups[1].Value, CultureInfo.InvariantCulture);
                int w = ResolvePdfInt(latin1, scalarInts, header, "Width");
                int h = ResolvePdfInt(latin1, scalarInts, header, "Height");
                int bpc = ResolvePdfInt(latin1, scalarInts, header, "BitsPerComponent");
                int streamLen = ResolvePdfInt(latin1, scalarInts, header, "Length");
                int predictor = ResolvePdfInt(latin1, scalarInts, header, "Predictor");
                int dataStart = om.Index + om.Length;
                if (w <= 0 || h <= 0 || bpc != 8 || streamLen <= 0 || dataStart + streamLen > pdfBytes.Length)
                    continue;

                byte[] compressed = new byte[streamLen];
                Buffer.BlockCopy(pdfBytes, dataStart, compressed, 0, streamLen);
                byte[] inflated = InflateZlib(compressed);
                byte[] rgb = (predictor >= 10 && predictor <= 15) ? UnfilterPngRows(inflated, w, h, 3) : inflated;
                if (rgb.Length != w * h * 3) continue;

                int maxDiff = 0;
                for (int i = 0; i < rgb.Length; i += 3)
                {
                    int rg = Math.Abs(rgb[i] - rgb[i + 1]);
                    int gb = Math.Abs(rgb[i + 1] - rgb[i + 2]);
                    int rb = Math.Abs(rgb[i] - rgb[i + 2]);
                    int m = Math.Max(rg, Math.Max(gb, rb));
                    if (m > maxDiff) maxDiff = m;
                }

                PdfImageStream img = new PdfImageStream();
                img.ObjectId = objId;
                img.Width = w;
                img.Height = h;
                img.BitsPerComponent = bpc;
                img.ColorSpace = "/DeviceRGB";
                img.RgbBytes = rgb;
                img.CompressedFlateBytes = streamLen;
                img.MaxRgbChannelDiff = maxDiff;
                img.MaxRgbChannelDiffZero = (maxDiff == 0);
                images.Add(img);
            }
            return images;
        }
        [STAThread]
        public static int Main(string[] args)
        {
            string outDir = Path.GetFullPath("work\\t20-scanner\\benchmark");
            string adf3Pdf = "";

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--out-dir" && i + 1 < args.Length) { outDir = Path.GetFullPath(args[++i]); }
                else if (args[i] == "--adf3-pdf" && i + 1 < args.Length) { adf3Pdf = Path.GetFullPath(args[++i]); }
            }

            string previewDir = Path.Combine(outDir, "previews");
            Directory.CreateDirectory(outDir);
            Directory.CreateDirectory(previewDir);

            List<AssertionRecord> checks = new List<AssertionRecord>();
            List<BenchmarkRow> rows = new List<BenchmarkRow>();
            List<BenchmarkRow> adfRows = new List<BenchmarkRow>();
            List<string> previewPaths = new List<string>();
            long batch20TotalBytes = 0L;
            long batch20EstimatedPdfBytes = 0L;
            int batch20Pages = 0;

            Console.WriteLine("=== Diwan T20 DocumentImageEncoder Benchmark & Verification ===");
            Console.WriteLine("OutDir: " + outDir);

            // 1) Inverted 1-bpp DIB polarity normalization (bottom-up & top-down)
            byte[,] pattern = new byte[7, 13];
            pattern[0, 0] = 1;
            pattern[0, 1] = 0;
            pattern[0, 12] = 1;
            pattern[3, 5] = 1;
            pattern[6, 0] = 0;
            pattern[6, 12] = 1;
            foreach (bool topDown in new bool[] { false, true })
            {
                byte[] dib = BuildInverted1bppDib(13, 7, topDown, pattern);
                IntPtr ptr = Marshal.AllocHGlobal(dib.Length);
                try
                {
                    Marshal.Copy(dib, 0, ptr, dib.Length);
                    EncodedPageResult res = DocumentImageEncoder.EncodeDib(ptr, (ulong)dib.Length, "bw", "png", 300, null);
                    int pw, ph; byte bd, ct; bool hasPhys; uint px, py; string perr;
                    bool validPng = ValidatePngStructure(res.Bytes, out pw, out ph, out bd, out ct, out hasPhys, out px, out py, out perr);
                    bool exactPixels = validPng && pw == 13 && ph == 7 && bd == 1 && ct == 0 && hasPhys && px >= 11800 && py >= 11800;
                    if (exactPixels)
                    {
                        using (MemoryStream ms = new MemoryStream(res.Bytes))
                        {
                            PngBitmapDecoder dec = new PngBitmapDecoder(ms, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                            BitmapSource frame = dec.Frames[0];
                            int decStride = (13 + 7) / 8;
                            byte[] rawDec = new byte[decStride * 7];
                            frame.CopyPixels(rawDec, decStride, 0);
                            for (int y = 0; y < 7; y++)
                            {
                                for (int x = 0; x < 13; x++)
                                {
                                    int bit = (rawDec[y * decStride + (x >> 3)] >> (7 - (x & 7))) & 1;
                                    int expectedBit = pattern[y, x] != 0 ? 0 : 1;
                                    if (bit != expectedBit) exactPixels = false;
                                }
                            }
                        }
                    }
                    AssertCheck(checks, "inverted_1bpp_dib_" + (topDown ? "topdown" : "bottomup"), exactPixels,
                        "valid=" + validPng + " dims=" + pw + "x" + ph + " bpc=" + bd + " ct=" + ct + " pHYs=" + px + "x" + py + (perr != null ? " err=" + perr : ""));
                }
                finally { Marshal.FreeHGlobal(ptr); }
            }

            // 2) Corrupt / oversized DIB rejection checks
            byte[] smallBacking = new byte[128];
            VerifyDibRejection("width_zero", 40, 0, 100, 24, 128UL, smallBacking, checks);
            VerifyDibRejection("width_16385", 40, 16385, 100, 24, 128UL, smallBacking, checks);
            VerifyDibRejection("biSize_10", 10, 100, 100, 24, 128UL, smallBacking, checks);
            VerifyDibRejection("globalBytes_too_small", 40, 100, 100, 24, 128UL, smallBacking, checks);
            VerifyDibRejection("oversized_5000x5000_rgba_gt_64mib", 40, 5000, 5000, 24, 80000000UL, smallBacking, checks);

            // 3) WPF Q=75 bug regression & Huffman lossless proof (Gray8 + Bgr24)
            bool dummyColor;
            Rectangle dummyCrop;
            byte[] testGrayPage = RenderSyntheticCategory("dense_arabic_legal_text", 99, out dummyColor, out dummyCrop);
            byte[] rawWic90 = EncodeWicRawJpeg(testGrayPage, A4Width, A4Height, A4Width, System.Windows.Media.PixelFormats.Gray8, 90);
            byte[] rawWic75 = EncodeWicRawJpeg(testGrayPage, A4Width, A4Height, A4Width, System.Windows.Media.PixelFormats.Gray8, 75);
            byte[] rawWic76 = EncodeWicRawJpeg(testGrayPage, A4Width, A4Height, A4Width, System.Windows.Media.PixelFormats.Gray8, 76);

            EncodedPageResult encQ75 = DocumentImageEncoder.EncodeRawGray8(testGrayPage, A4Width, A4Height, Dpi300, Dpi300, "jpeg", new PageCompressionBudget { ExplicitJpegQuality = 75 });
            EncodedPageResult encQ76 = DocumentImageEncoder.EncodeRawGray8(testGrayPage, A4Width, A4Height, Dpi300, Dpi300, "jpeg", new PageCompressionBudget { ExplicitJpegQuality = 76 });
            bool q75Ok = encQ75.Quality == 76 && encQ75.Bytes.Length == encQ76.Bytes.Length && encQ75.Bytes.Length < rawWic90.Length;
            AssertCheck(checks, "wpf_q75_bug_regression", q75Ok,
                "reportedQ=" + encQ75.Quality + " encQ75=" + encQ75.Bytes.Length + " encQ76=" + encQ76.Bytes.Length + " rawWic75=" + rawWic75.Length + " rawWic76=" + rawWic76.Length + " rawWic90=" + rawWic90.Length);

            // Huffman lossless proof — Gray8
            byte[] optGray = DocumentImageEncoder.OptimizeBaselineJpegHuffman(rawWic76);
            int dw1, dh1, dw2, dh2;
            byte[] decRawGray = DecodeImageToGray8(rawWic76, "image/jpeg", out dw1, out dh1);
            byte[] decOptGray = DecodeImageToGray8(optGray, "image/jpeg", out dw2, out dh2);
            int maxGrayDiff = 0;
            if (dw1 == dw2 && dh1 == dh2)
            {
                for (int i = 0; i < decRawGray.Length; i++)
                {
                    int d = Math.Abs(decRawGray[i] - decOptGray[i]);
                    if (d > maxGrayDiff) maxGrayDiff = d;
                }
            }
            else maxGrayDiff = 255;
            AssertCheck(checks, "huffman_lossless_gray8", maxGrayDiff == 0 && optGray.Length <= rawWic76.Length,
                "maxPixelDiff=" + maxGrayDiff + " rawBytes=" + rawWic76.Length + " optBytes=" + optGray.Length);

            // Huffman lossless proof — Bgr24
            bool scColor; Rectangle scCrop;
            byte[] testColorPage = RenderSyntheticCategory("synthetic_colored_stamps", 99, out scColor, out scCrop);
            byte[] rawColorJpg = EncodeWicRawJpeg(testColorPage, A4Width, A4Height, A4Width * 3, System.Windows.Media.PixelFormats.Bgr24, 78);
            byte[] optColorJpg = DocumentImageEncoder.OptimizeBaselineJpegHuffman(rawColorJpg);
            byte[] decRawColor = DecodeImageToBgr24(rawColorJpg, "image/jpeg", out dw1, out dh1);
            byte[] decOptColor = DecodeImageToBgr24(optColorJpg, "image/jpeg", out dw2, out dh2);
            int maxColorDiff = 0;
            if (dw1 == dw2 && dh1 == dh2)
            {
                for (int i = 0; i < decRawColor.Length; i++)
                {
                    int d = Math.Abs(decRawColor[i] - decOptColor[i]);
                    if (d > maxColorDiff) maxColorDiff = d;
                }
            }
            else maxColorDiff = 255;
            AssertCheck(checks, "huffman_lossless_bgr24", maxColorDiff == 0 && optColorJpg.Length <= rawColorJpg.Length,
                "maxPixelDiff=" + maxColorDiff + " rawBytes=" + rawColorJpg.Length + " optBytes=" + optColorJpg.Length);

            // 4) Monochrome 1-bpp A4 300 DPI text test
            byte[] mono1bpp = BuildSynthetic1bppPage(A4Width, A4Height);
            Stopwatch swMono = Stopwatch.StartNew();
            EncodedPageResult monoRes = DocumentImageEncoder.EncodeRaw1bpp(mono1bpp, A4Width, A4Height, Dpi300, Dpi300, "auto", null);
            swMono.Stop();
            int mw, mh; byte mbd, mct; bool mphys; uint mpx, mpy; string merr;
            bool monoValid = ValidatePngStructure(monoRes.Bytes, out mw, out mh, out mbd, out mct, out mphys, out mpx, out mpy, out merr);
            AssertCheck(checks, "monochrome_1bpp_text_png", monoValid && mbd == 1 && mct == 0 && mphys && mw == A4Width && mh == A4Height,
                "bytes=" + monoRes.Bytes.Length + " bpc=" + mbd + " ct=" + mct + " pHYs=" + mpx + "x" + mpy + (merr != null ? " err=" + merr : ""));
            BenchmarkRow monoRow = new BenchmarkRow();
            monoRow.Category = "monochrome_1bpp_text";
            monoRow.Variant = "auto";
            monoRow.IsColor = false;
            monoRow.Width = A4Width;
            monoRow.Height = A4Height;
            monoRow.DpiX = monoRes.DpiX;
            monoRow.DpiY = monoRes.DpiY;
            monoRow.RawBytes = mono1bpp.LongLength;
            monoRow.BaselinePngBytes = monoRes.Bytes.LongLength;
            monoRow.CompressedBytes = monoRes.Bytes.LongLength;
            monoRow.ReductionVsPngPct = 0.0;
            monoRow.ReductionVsRawPct = 100.0 * (1.0 - (monoRes.Bytes.LongLength / (double)mono1bpp.LongLength));
            monoRow.Encoding = monoRes.Encoding;
            monoRow.Quality = monoRes.Quality;
            monoRow.Components = monoRes.Components;
            monoRow.BitsPerComponent = monoRes.BitsPerComponent;
            monoRow.CompressionAttempts = monoRes.CompressionAttempts;
            monoRow.ElapsedMs = swMono.Elapsed.TotalMilliseconds;
            monoRow.PeakWorkingSetBytes = Process.GetCurrentProcess().PeakWorkingSet64;
            monoRow.GcTotalMemoryBytes = GC.GetTotalMemory(false);
            monoRow.Metrics = new QualityMetrics { Lossless = true, PsnrDb = 99.99, EdgePsnrDb = 99.99, LocalContrastRatio = 1.0, Ssim = 1.0, MaxPixelDiff = 0 };
            rows.Add(monoRow);
            // 5) All 13 single-page synthetic 300 DPI A4 benchmark categories
            string[] categories = new string[]
            {
                "dense_arabic_legal_text",
                "small_arabic_fonts",
                "arabic_western_numerals",
                "case_numbers_and_dates",
                "faint_grayscale_text",
                "thin_table_borders",
                "synthetic_signatures",
                "synthetic_colored_stamps",
                "handwritten_annotations",
                "mixed_photo_and_text",
                "light_and_dark_backgrounds",
                "noisy_scanned_paper",
                "blank_and_nearly_blank"
            };
            HashSet<string> previewCategories = new HashSet<string>(StringComparer.Ordinal)
            {
                "small_arabic_fonts",
                "faint_grayscale_text",
                "synthetic_colored_stamps",
                "noisy_scanned_paper"
            };

            foreach (string cat in categories)
            {
                bool isColor;
                Rectangle crop;
                byte[] pixels = RenderSyntheticCategory(cat, 1, out isColor, out crop);
                EncodedPageResult baselinePng = isColor
                    ? DocumentImageEncoder.EncodeRawBgr24(pixels, A4Width, A4Height, Dpi300, Dpi300, "png", null)
                    : DocumentImageEncoder.EncodeRawGray8(pixels, A4Width, A4Height, Dpi300, Dpi300, "png", null);

                Stopwatch sw = Stopwatch.StartNew();
                PageCompressionBudget budget = new PageCompressionBudget { PageIndex = 1, MaxPages = 1, MaxTotalBytes = MaxTotalBytesBudget, AccumulatedBytes = 0L };
                EncodedPageResult res = isColor
                    ? DocumentImageEncoder.EncodeRawBgr24(pixels, A4Width, A4Height, Dpi300, Dpi300, "auto", budget)
                    : DocumentImageEncoder.EncodeRawGray8(pixels, A4Width, A4Height, Dpi300, Dpi300, "auto", budget);
                sw.Stop();

                int decW, decH;
                byte[] decoded = isColor
                    ? DecodeImageToBgr24(res.Bytes, res.MimeType, out decW, out decH)
                    : DecodeImageToGray8(res.Bytes, res.MimeType, out decW, out decH);
                QualityMetrics qm = isColor
                    ? ComputeMetricsBgr24(pixels, decoded, A4Width, A4Height)
                    : ComputeMetricsGray(pixels, decoded, A4Width, A4Height);

                if (previewCategories.Contains(cat))
                {
                    foreach (int zoom in new int[] { 100, 200, 400 })
                    {
                        string pName = cat + "-zoom-" + zoom + ".png";
                        string pPath = Path.Combine(previewDir, pName);
                        SaveComparisonPreviewPng(pPath, pixels, decoded, A4Width, A4Height, isColor, crop, zoom);
                        previewPaths.Add(pPath);
                    }
                }

                long rawBytes = pixels.LongLength;
                BenchmarkRow row = new BenchmarkRow();
                row.Category = cat;
                row.Variant = "auto";
                row.IsColor = isColor;
                row.Width = res.Width;
                row.Height = res.Height;
                row.DpiX = res.DpiX;
                row.DpiY = res.DpiY;
                row.RawBytes = rawBytes;
                row.BaselinePngBytes = baselinePng.Bytes.LongLength;
                row.CompressedBytes = res.Bytes.LongLength;
                row.ReductionVsPngPct = 100.0 * (1.0 - (res.Bytes.LongLength / (double)baselinePng.Bytes.LongLength));
                row.ReductionVsRawPct = 100.0 * (1.0 - (res.Bytes.LongLength / (double)rawBytes));
                row.Encoding = res.Encoding;
                row.Quality = res.Quality;
                row.Components = res.Components;
                row.BitsPerComponent = res.BitsPerComponent;
                row.CompressionAttempts = res.CompressionAttempts;
                row.ElapsedMs = sw.Elapsed.TotalMilliseconds;
                row.PeakWorkingSetBytes = Process.GetCurrentProcess().PeakWorkingSet64;
                row.GcTotalMemoryBytes = GC.GetTotalMemory(false);
                row.Metrics = qm;
                rows.Add(row);

                Console.WriteLine(string.Format(
                    CultureInfo.InvariantCulture,
                    "  {0,-28} enc={1,-10} q={2,2} png={3,8}B out={4,8}B red={5,5:0.0}% psnr={6,5:0.0}dB ssim={7:0.0000} {8,4:0}ms",
                    cat, res.Encoding, res.Quality, baselinePng.Bytes.LongLength, res.Bytes.LongLength,
                    row.ReductionVsPngPct, qm.PsnrDb, qm.Ssim, row.ElapsedMs));
            }

            // 6) Category 14: twenty_page_mixed_batch (20 distinct A4 300 DPI pages)
            string[] batchPattern = new string[]
            {
                "dense_arabic_legal_text", "dense_arabic_legal_text", "thin_table_borders", "dense_arabic_legal_text",
                "faint_grayscale_text", "synthetic_signatures", "small_arabic_fonts", "synthetic_colored_stamps",
                "dense_arabic_legal_text", "noisy_scanned_paper", "arabic_western_numerals", "case_numbers_and_dates",
                "thin_table_borders", "mixed_photo_and_text", "light_and_dark_backgrounds", "dense_arabic_legal_text",
                "faint_grayscale_text", "synthetic_colored_stamps", "handwritten_annotations", "blank_and_nearly_blank"
            };
            batch20Pages = batchPattern.Length;
            long batch20RawTotal = 0L;
            long batch20PngTotal = 0L;
            double batch20Ms = 0.0;
            double batch20SsimSum = 0.0;
            double batch20PsnrSum = 0.0;
            double batch20EdgePsnrSum = 0.0;
            double batch20ContrastSum = 0.0;
            int batch20MaxAttempts = 0;

            for (int idx = 0; idx < batchPattern.Length; idx++)
            {
                bool isColor; Rectangle crop;
                byte[] pixels = RenderSyntheticCategory(batchPattern[idx], 100 + idx, out isColor, out crop);
                EncodedPageResult bPng = isColor
                    ? DocumentImageEncoder.EncodeRawBgr24(pixels, A4Width, A4Height, Dpi300, Dpi300, "png", null)
                    : DocumentImageEncoder.EncodeRawGray8(pixels, A4Width, A4Height, Dpi300, Dpi300, "png", null);

                PageCompressionBudget budget = new PageCompressionBudget
                {
                    PageIndex = idx + 1,
                    MaxPages = batchPattern.Length,
                    MaxTotalBytes = MaxTotalBytesBudget,
                    AccumulatedBytes = batch20TotalBytes
                };
                Stopwatch sw = Stopwatch.StartNew();
                EncodedPageResult res = isColor
                    ? DocumentImageEncoder.EncodeRawBgr24(pixels, A4Width, A4Height, Dpi300, Dpi300, "auto", budget)
                    : DocumentImageEncoder.EncodeRawGray8(pixels, A4Width, A4Height, Dpi300, Dpi300, "auto", budget);
                sw.Stop();

                int decW, decH;
                byte[] decoded = isColor
                    ? DecodeImageToBgr24(res.Bytes, res.MimeType, out decW, out decH)
                    : DecodeImageToGray8(res.Bytes, res.MimeType, out decW, out decH);
                QualityMetrics qm = isColor
                    ? ComputeMetricsBgr24(pixels, decoded, A4Width, A4Height)
                    : ComputeMetricsGray(pixels, decoded, A4Width, A4Height);

                batch20RawTotal += pixels.LongLength;
                batch20PngTotal += bPng.Bytes.LongLength;
                batch20TotalBytes += res.Bytes.LongLength;
                batch20Ms += sw.Elapsed.TotalMilliseconds;
                batch20SsimSum += qm.Ssim;
                batch20PsnrSum += qm.PsnrDb;
                batch20EdgePsnrSum += qm.EdgePsnrDb;
                batch20ContrastSum += qm.LocalContrastRatio;
                if (res.CompressionAttempts > batch20MaxAttempts) batch20MaxAttempts = res.CompressionAttempts;
            }
            batch20EstimatedPdfBytes = batch20TotalBytes + 1024L + batch20Pages * 768L;
            AssertCheck(checks, "twenty_page_mixed_batch_budget", batch20TotalBytes <= MaxTotalBytesBudget && batch20EstimatedPdfBytes < MaxDocumentBytes25MiB,
                "pages=20 totalBytes=" + batch20TotalBytes + " estPdfBytes=" + batch20EstimatedPdfBytes + " budget=" + MaxTotalBytesBudget + " max25MiB=" + MaxDocumentBytes25MiB);

            BenchmarkRow batchRow = new BenchmarkRow();
            batchRow.Category = "twenty_page_mixed_batch";
            batchRow.Variant = "adaptive-20p";
            batchRow.IsColor = true;
            batchRow.Width = A4Width;
            batchRow.Height = A4Height;
            batchRow.DpiX = Dpi300;
            batchRow.DpiY = Dpi300;
            batchRow.RawBytes = batch20RawTotal;
            batchRow.BaselinePngBytes = batch20PngTotal;
            batchRow.CompressedBytes = batch20TotalBytes;
            batchRow.ReductionVsPngPct = 100.0 * (1.0 - (batch20TotalBytes / (double)batch20PngTotal));
            batchRow.ReductionVsRawPct = 100.0 * (1.0 - (batch20TotalBytes / (double)batch20RawTotal));
            batchRow.Encoding = "mixed-jpeg-png";
            batchRow.Quality = 0;
            batchRow.Components = 0;
            batchRow.BitsPerComponent = 8;
            batchRow.CompressionAttempts = batch20MaxAttempts;
            batchRow.ElapsedMs = batch20Ms;
            batchRow.PeakWorkingSetBytes = Process.GetCurrentProcess().PeakWorkingSet64;
            batchRow.GcTotalMemoryBytes = GC.GetTotalMemory(false);
            batchRow.Metrics = new QualityMetrics
            {
                Lossless = false,
                PsnrDb = batch20PsnrSum / batch20Pages,
                EdgePsnrDb = batch20EdgePsnrSum / batch20Pages,
                LocalContrastRatio = batch20ContrastSum / batch20Pages,
                Ssim = batch20SsimSum / batch20Pages,
                MaxPixelDiff = 0
            };
            rows.Add(batchRow);
            // 7) Read-only ADF3.pdf baseline benchmark (NEVER write images/text/crops from ADF3.pdf!)
            if (!string.IsNullOrEmpty(adf3Pdf) && File.Exists(adf3Pdf))
            {
                List<PdfImageStream> streams = ExtractAdf3RgbStreamsReadOnly(adf3Pdf);
                bool foundThree = streams.Count == 3;
                bool allZeroDiff = foundThree;
                int maxSeenDiff = 0;
                for (int s = 0; s < streams.Count; s++)
                {
                    if (!streams[s].MaxRgbChannelDiffZero) allZeroDiff = false;
                    if (streams[s].MaxRgbChannelDiff > maxSeenDiff) maxSeenDiff = streams[s].MaxRgbChannelDiff;
                }
                AssertCheck(checks, "adf3_readonly_rgb_is_grayscale", allZeroDiff,
                    "streams=" + streams.Count + " maxRgbChannelDiff=" + maxSeenDiff);

                int[] explicitQs = new int[] { 0, 80, 76, 70 };
                for (int s = 0; s < streams.Count; s++)
                {
                    PdfImageStream st = streams[s];
                    byte[] gray = Rgb24ToGray8(st.RgbBytes, st.Width, st.Height);
                    EncodedPageResult pngBase = DocumentImageEncoder.EncodeRawGray8(gray, st.Width, st.Height, Dpi300, Dpi300, "png", null);

                    foreach (int q in explicitQs)
                    {
                        string variant = q == 0 ? "auto" : ("q" + q);
                        PageCompressionBudget bud = new PageCompressionBudget
                        {
                            PageIndex = s + 1,
                            MaxPages = streams.Count,
                            MaxTotalBytes = MaxTotalBytesBudget,
                            AccumulatedBytes = 0L,
                            ExplicitJpegQuality = q
                        };
                        Stopwatch sw = Stopwatch.StartNew();
                        EncodedPageResult res = DocumentImageEncoder.EncodeRawGray8(gray, st.Width, st.Height, Dpi300, Dpi300, q == 0 ? "auto" : "jpeg", bud);
                        sw.Stop();
                        int dw, dh;
                        byte[] dec = DecodeImageToGray8(res.Bytes, res.MimeType, out dw, out dh);
                        QualityMetrics qm = ComputeMetricsGray(gray, dec, st.Width, st.Height);

                        BenchmarkRow ar = new BenchmarkRow();
                        ar.Category = "adf3_page_" + (s + 1);
                        ar.Variant = variant;
                        ar.IsColor = false;
                        ar.Width = st.Width;
                        ar.Height = st.Height;
                        ar.DpiX = res.DpiX;
                        ar.DpiY = res.DpiY;
                        ar.RawBytes = st.CompressedFlateBytes;
                        ar.BaselinePngBytes = pngBase.Bytes.LongLength;
                        ar.CompressedBytes = res.Bytes.LongLength;
                        ar.ReductionVsPngPct = 100.0 * (1.0 - (res.Bytes.LongLength / (double)pngBase.Bytes.LongLength));
                        ar.ReductionVsRawPct = 100.0 * (1.0 - (res.Bytes.LongLength / (double)st.CompressedFlateBytes));
                        ar.Encoding = res.Encoding;
                        ar.Quality = res.Quality;
                        ar.Components = res.Components;
                        ar.BitsPerComponent = res.BitsPerComponent;
                        ar.CompressionAttempts = res.CompressionAttempts;
                        ar.ElapsedMs = sw.Elapsed.TotalMilliseconds;
                        ar.PeakWorkingSetBytes = Process.GetCurrentProcess().PeakWorkingSet64;
                        ar.GcTotalMemoryBytes = GC.GetTotalMemory(false);
                        ar.Metrics = qm;
                        adfRows.Add(ar);

                        Console.WriteLine(string.Format(
                            CultureInfo.InvariantCulture,
                            "  adf3_page_{0} [{1,-4}] enc={2,-10} q={3,2} pdfFlate={4,8}B png8={5,8}B out={6,8}B vsFlate={7,5:0.0}% psnr={8,5:0.0}dB edge={9,5:0.0}dB ssim={10:0.0000} contrast={11:0.000}",
                            (s + 1), variant, res.Encoding, res.Quality, st.CompressedFlateBytes, pngBase.Bytes.LongLength,
                            res.Bytes.LongLength, ar.ReductionVsRawPct, qm.PsnrDb, qm.EdgePsnrDb, qm.Ssim, qm.LocalContrastRatio));
                    }
                }
            }
            else
            {
                Console.WriteLine("  [SKIP] ADF3.pdf baseline not provided or not found.");
            }

            bool allPassed = true;
            for (int i = 0; i < checks.Count; i++) if (!checks[i].Passed) allPassed = false;

            string jsonPath = Path.Combine(outDir, "benchmark-results.json");
            StringBuilder jb = new StringBuilder();
            jb.AppendLine("{");
            jb.AppendLine("  \"generatedAtUtc\": " + JStr(DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture)) + ",");
            jb.AppendLine("  \"allAssertionsPassed\": " + (allPassed ? "true" : "false") + ",");
            jb.AppendLine("  \"peakWorkingSetBytes\": " + Process.GetCurrentProcess().PeakWorkingSet64 + ",");
            jb.AppendLine("  \"twentyPageBatch\": { \"pages\": " + batch20Pages + ", \"totalBytes\": " + batch20TotalBytes + ", \"estimatedPdfBytes\": " + batch20EstimatedPdfBytes + ", \"budgetBytes\": " + MaxTotalBytesBudget + ", \"max25MiB\": " + MaxDocumentBytes25MiB + " },");
            jb.AppendLine("  \"assertions\": [");
            for (int i = 0; i < checks.Count; i++)
            {
                AssertionRecord c = checks[i];
                jb.Append("    {\"name\": " + JStr(c.Name) + ", \"passed\": " + (c.Passed ? "true" : "false") + ", \"detail\": " + JStr(c.Detail) + "}");
                jb.AppendLine(i + 1 < checks.Count ? "," : "");
            }
            jb.AppendLine("  ],");
            jb.AppendLine("  \"syntheticCategories\": [");
            AppendJsonRows(jb, rows);
            jb.AppendLine("  ],");
            jb.AppendLine("  \"adf3SanitizedMetrics\": [");
            AppendJsonRows(jb, adfRows);
            jb.AppendLine("  ],");
            jb.AppendLine("  \"previewPngs\": [");
            for (int i = 0; i < previewPaths.Count; i++)
            {
                jb.Append("    " + JStr(previewPaths[i]));
                jb.AppendLine(i + 1 < previewPaths.Count ? "," : "");
            }
            jb.AppendLine("  ]");
            jb.AppendLine("}");
            File.WriteAllText(jsonPath, jb.ToString(), new UTF8Encoding(false));

            string mdPath = Path.Combine(outDir, "benchmark-summary.md");
            StringBuilder mb = new StringBuilder();
            mb.AppendLine("# T20 Compression Benchmark Summary");
            mb.AppendLine();
            mb.AppendLine("- All assertions passed: **" + (allPassed ? "YES" : "NO") + "**");
            mb.AppendLine("- Peak working set: **" + JNum(Process.GetCurrentProcess().PeakWorkingSet64 / (1024.0 * 1024.0), 1) + " MiB**");
            mb.AppendLine("- 20-page mixed batch total: **" + batch20TotalBytes.ToString("N0", CultureInfo.InvariantCulture) + " B** (est. PDF: **" + batch20EstimatedPdfBytes.ToString("N0", CultureInfo.InvariantCulture) + " B** vs 25,600,000 B budget / 26,214,400 B 25 MiB cap)");
            mb.AppendLine();
            mb.AppendLine("## Synthetic 300 DPI A4 Categories");
            mb.AppendLine();
            mb.AppendLine("| Category | Encoding | Q | C | BPC | Baseline PNG (B) | Compressed (B) | vs PNG | PSNR (dB) | Edge PSNR | Contrast | SSIM | ms |");
            mb.AppendLine("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
            for (int i = 0; i < rows.Count; i++)
            {
                BenchmarkRow r = rows[i];
                mb.AppendLine(string.Format(
                    CultureInfo.InvariantCulture,
                    "| {0} | {1} | {2} | {3} | {4} | {5:N0} | {6:N0} | {7:0.0}% | {8:0.00} | {9:0.00} | {10:0.000} | {11:0.0000} | {12:0} |",
                    r.Category, r.Encoding, r.Quality, r.Components, r.BitsPerComponent, r.BaselinePngBytes, r.CompressedBytes,
                    r.ReductionVsPngPct, r.Metrics.PsnrDb, r.Metrics.EdgePsnrDb, r.Metrics.LocalContrastRatio, r.Metrics.Ssim, r.ElapsedMs));
            }
            if (adfRows.Count > 0)
            {
                mb.AppendLine();
                mb.AppendLine("## Read-Only ADF3.pdf Sanitized Metrics (no image/text exported)");
                mb.AppendLine();
                mb.AppendLine("| Stream | Variant | Encoding | Q | PDF Flate (B) | Gray PNG8 (B) | Output (B) | vs Flate | vs PNG8 | PSNR (dB) | Edge PSNR | Contrast | SSIM |");
                mb.AppendLine("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
                for (int i = 0; i < adfRows.Count; i++)
                {
                    BenchmarkRow r = adfRows[i];
                    mb.AppendLine(string.Format(
                        CultureInfo.InvariantCulture,
                        "| {0} | {1} | {2} | {3} | {4:N0} | {5:N0} | {6:N0} | {7:0.0}% | {8:0.0}% | {9:0.00} | {10:0.00} | {11:0.000} | {12:0.0000} |",
                        r.Category, r.Variant, r.Encoding, r.Quality, r.RawBytes, r.BaselinePngBytes, r.CompressedBytes,
                        r.ReductionVsRawPct, r.ReductionVsPngPct, r.Metrics.PsnrDb, r.Metrics.EdgePsnrDb, r.Metrics.LocalContrastRatio, r.Metrics.Ssim));
                }
            }
            mb.AppendLine();
            mb.AppendLine("## Assertions");
            mb.AppendLine();
            for (int i = 0; i < checks.Count; i++)
            {
                mb.AppendLine("- [" + (checks[i].Passed ? "x" : " ") + "] `" + checks[i].Name + "` — " + checks[i].Detail);
            }
            File.WriteAllText(mdPath, mb.ToString(), new UTF8Encoding(false));

            Console.WriteLine("Result: " + (allPassed ? "ALL ASSERTIONS PASSED" : "ONE OR MORE ASSERTIONS FAILED"));
            return allPassed ? 0 : 1;
        }

        static void AppendJsonRows(StringBuilder jb, List<BenchmarkRow> list)
        {
            for (int i = 0; i < list.Count; i++)
            {
                BenchmarkRow r = list[i];
                jb.Append("    {");
                jb.Append("\"category\":" + JStr(r.Category));
                jb.Append(",\"variant\":" + JStr(r.Variant));
                jb.Append(",\"isColor\":" + (r.IsColor ? "true" : "false"));
                jb.Append(",\"width\":" + r.Width + ",\"height\":" + r.Height);
                jb.Append(",\"dpiX\":" + JNum(r.DpiX, 1) + ",\"dpiY\":" + JNum(r.DpiY, 1));
                jb.Append(",\"rawBytes\":" + r.RawBytes);
                jb.Append(",\"baselinePngBytes\":" + r.BaselinePngBytes);
                jb.Append(",\"compressedBytes\":" + r.CompressedBytes);
                jb.Append(",\"reductionVsPngPct\":" + JNum(r.ReductionVsPngPct, 2));
                jb.Append(",\"reductionVsRawPct\":" + JNum(r.ReductionVsRawPct, 2));
                jb.Append(",\"encoding\":" + JStr(r.Encoding));
                jb.Append(",\"quality\":" + r.Quality);
                jb.Append(",\"components\":" + r.Components);
                jb.Append(",\"bitsPerComponent\":" + r.BitsPerComponent);
                jb.Append(",\"compressionAttempts\":" + r.CompressionAttempts);
                jb.Append(",\"elapsedMs\":" + JNum(r.ElapsedMs, 1));
                jb.Append(",\"peakWorkingSetBytes\":" + r.PeakWorkingSetBytes);
                jb.Append(",\"gcTotalMemoryBytes\":" + r.GcTotalMemoryBytes);
                jb.Append(",\"lossless\":" + (r.Metrics.Lossless ? "true" : "false"));
                jb.Append(",\"psnrDb\":" + JNum(r.Metrics.PsnrDb, 2));
                jb.Append(",\"edgePsnrDb\":" + JNum(r.Metrics.EdgePsnrDb, 2));
                jb.Append(",\"localContrastRatio\":" + JNum(r.Metrics.LocalContrastRatio, 4));
                jb.Append(",\"ssim\":" + JNum(r.Metrics.Ssim, 5));
                jb.Append(",\"maxPixelDiff\":" + r.Metrics.MaxPixelDiff);
                jb.Append("}");
                jb.AppendLine(i + 1 < list.Count ? "," : "");
            }
        }
    }
}