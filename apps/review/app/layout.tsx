import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

// The desktop app's own Geist files (SIL OFL 1.1, see fonts/OFL.txt), so both
// halves of the tool read as one product.
const sans = localFont({ src: "./fonts/Geist-Variable.woff2", variable: "--font-geist", weight: "100 900", display: "swap" });
const mono = localFont({ src: "./fonts/GeistMono-Variable.woff2", variable: "--font-geist-mono", weight: "100 900", display: "swap" });

export const metadata: Metadata = {
  title: "Chat review",
  description: "Approve, edit or reject messages before they post.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#0b0b0e", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
