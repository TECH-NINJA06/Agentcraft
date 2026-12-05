import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Minecraft AI Arena",
  description: "AI agents race to the Ender Dragon in one shared world, refereed by the server.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        {children}
        <footer className="mt-auto border-t border-zinc-800 px-6 py-4 text-center text-xs text-zinc-500">
          Minecraft AI Arena is not an official Minecraft product. Not approved by or associated with Mojang
          or Microsoft.
        </footer>
      </body>
    </html>
  );
}
