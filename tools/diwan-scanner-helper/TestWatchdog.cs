// Test-only entry point. Compiled separately from the shipped Windows helper.
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Threading;

namespace DiwanScannerHelper
{
    static class TestWatchdog
    {
        static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "sleep")
            {
                Thread.Sleep(96000);
                return 0;
            }
            string exe = typeof(TestWatchdog).Assembly.Location;
            string hash;
            using (var sha = SHA256.Create())
                hash = BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(exe))).Replace("-", "");
            foreach (bool accept in new[] { false, true })
            {
                int updates = 0;
                int code;
                bool timedOut;
                var elapsed = Stopwatch.StartNew();
                Program.RunWorkerWithWatchdog(exe, hash, "sleep", 135, out code, out timedOut,
                    delegate { updates++; return accept; }, () => true);
                Console.WriteLine("accept={0} renewals={1} seconds={2}", accept, updates, elapsed.Elapsed.TotalSeconds);
                if (accept && (timedOut || code != 0 || updates < 4 || elapsed.Elapsed.TotalSeconds < 95)) return 1;
                if (!accept && (code == 0 || updates != 1 || elapsed.Elapsed.TotalSeconds > 40)) return 2;
            }
            return 0;
        }
    }
}
