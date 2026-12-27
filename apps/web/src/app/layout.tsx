import type { Metadata, Viewport } from "next";

import { AppShell } from "@/components/layout/AppShell";
import { PwaRegistrar } from "@/components/layout/PwaRegistrar";

import "./globals.css";

export const metadata: Metadata = {
  title: "VoxStudio — 广电级专业声音创作平台",
  description: "插件化微内核 · 有声小说 / 广播剧 / 视频配音统一创作工作台",
  manifest: "/manifest.webmanifest",
  icons: { icon: "/icons/icon.svg" },
};

export const viewport: Viewport = {
  themeColor: "#0e0f12",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">
        <PwaRegistrar />
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
