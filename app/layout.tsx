import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import "./globals.css";
import { cn } from "@/lib/utils";
import { QueryProvider } from "@/lib/query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { AppShell } from "@/components/app/app-shell";
import { PwaRegistration } from "@/components/pwa-registration";

export const metadata: Metadata = {
  title: "Nexus — AI Job Agent",
  description: "Autonom jobbsökning och verifierade ansökningar från din Mac.",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [{ url: "/nexus-192.png", sizes: "192x192", type: "image/png" }],
    apple: [{ url: "/nexus-192.png", sizes: "192x192", type: "image/png" }],
  },
  appleWebApp: { capable: true, title: "Nexus", statusBarStyle: "default" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="sv" className={cn(GeistSans.variable, "font-sans")}>
      <body className="min-h-screen antialiased">
        <QueryProvider>
          <TooltipProvider>
            <AppShell>{children}</AppShell>
            <PwaRegistration />
            <Toaster position="bottom-right" />
          </TooltipProvider>
        </QueryProvider>
      </body>
    </html>
  );
}
