import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Twitch Instance Manager",
  description: "Drive several of your own Twitch chat accounts from one dashboard.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-ink-950">{children}</body>
    </html>
  );
}
