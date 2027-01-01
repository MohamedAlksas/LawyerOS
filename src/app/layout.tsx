import type { Metadata, Viewport } from 'next';
import './globals.css';
import './appearance.css';
import { appearanceBootstrap } from '@/lib/appearance';
import { AppearanceSync } from '@/components/appearance';
import { AppShell } from '@/components/app-shell';

export const metadata: Metadata = {
  title: {
    default: 'ديوان',
    template: '%s — ديوان',
  },
  applicationName: 'ديوان',
  description: 'نظام إدارة مكاتب المحاماة',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    title: 'ديوان',
    statusBarStyle: 'black-translucent',
  },
  icons: {
    icon: [
      { url: '/icons/icon.svg', type: 'image/svg+xml' },
      { url: '/icons/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/icons/favicon-16.png', sizes: '16x16', type: 'image/png' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    shortcut: '/icons/favicon.ico',
    apple: [
      { url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  },
};

export const viewport: Viewport = {
  themeColor: '#102F2B',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

const PRE_HYDRATION_LAUNCH_SCRIPT = `(function(){try{var p=location.pathname||'';if(p==='/offline'||p.indexOf('/offline/')===0)return;if(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches)return;var nav=performance&&performance.getEntriesByType?performance.getEntriesByType('navigation'):[];var t=nav&&nav[0]&&nav[0].type;if(t==='reload'||t==='back_forward')return;if(window.sessionStorage&&window.sessionStorage.getItem('diwan_launch_seen')==='1')return;document.documentElement.setAttribute('data-diwan-launch','pending');window.setTimeout(function(){document.documentElement.removeAttribute('data-diwan-launch');},4500);}catch(e){}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="ar-EG" dir="rtl" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: appearanceBootstrap }} />
        <script dangerouslySetInnerHTML={{ __html: PRE_HYDRATION_LAUNCH_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-[#F7F8F5] text-[#182E2A] antialiased">
        <AppearanceSync />
        <AppShell>
          {children}
        </AppShell>
      </body>
    </html>
  );
}
