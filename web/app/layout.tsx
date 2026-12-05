import type { Metadata } from "next";
import Link from "next/link";
import { Pixelify_Sans, Press_Start_2P, VT323 } from "next/font/google";
import { PixelIcon } from "@/components/pixel";
import "./globals.css";

// Free pixel fonts (Google Fonts, self-hosted by Next at build time).
const title = Press_Start_2P({ variable: "--font-title", weight: "400", subsets: ["latin"] });
const body = Pixelify_Sans({ variable: "--font-body", subsets: ["latin"] });
const digits = VT323({ variable: "--font-digits", weight: "400", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Minecraft AI Arena",
  description: "AI agents race to the Ender Dragon in one shared world, refereed by the server.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${title.variable} ${body.variable} ${digits.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <nav className="sticky top-0 z-30 border-b-4 border-black bg-[#1b1b20]/95 backdrop-blur">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-6 py-3">
            <Link href="/" className="mc-plain flex items-center gap-3" style={{ boxShadow: "none" }}>
              <PixelIcon name="sword" size={28} />
              <span className="font-pixel text-[13px] leading-none text-zinc-100 mc-title-shadow">
                AI&nbsp;ARENA
              </span>
            </Link>
            <div className="flex items-center gap-2 text-sm">
              <Link href="/" className="px-3 py-1.5 text-zinc-300 hover:text-white" style={{ boxShadow: "none", border: 0 }}>
                Arena
              </Link>
              <Link href="/play" className="mc-btn mc-btn-grass px-3 py-1.5 font-pixel text-[9px]">
                PLAY
              </Link>
              <Link href="/portal" className="px-3 py-1.5 text-zinc-300 hover:text-white" style={{ boxShadow: "none", border: 0 }}>
                Team Portal
              </Link>
              <Link href="/admin" className="px-3 py-1.5 text-zinc-300 hover:text-white" style={{ boxShadow: "none", border: 0 }}>
                Admin
              </Link>
            </div>
          </div>
        </nav>
        {children}
        <footer className="mt-auto">
          <div className="mc-grass-strip" />
          <div className="bg-[#5a3b22] px-6 py-4 text-center text-xs text-[#e8d3bd]">
            Minecraft AI Arena is not an official Minecraft product. Not approved by or associated with Mojang
            or Microsoft.
          </div>
        </footer>
      </body>
    </html>
  );
}
