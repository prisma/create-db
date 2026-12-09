import type { Metadata } from "next";
import { DM_Mono, DM_Sans } from "next/font/google";
import WebLayout from "./WebLayoutClient";

// Opening a /web page creates a temporary database for the visitor, so these
// pages stay out of search results. app/robots.ts also disallows /web/.
export const metadata: Metadata = {
  robots: { index: false },
};

// The workspace's type matches Prisma Console (and Studio 0.38.0): DM Sans
// and DM Mono, loaded here so only /web pages fetch them. studio-theme.ts and
// workspace.module.css apply them.
const dmSans = DM_Sans({ subsets: ["latin"], variable: "--font-dm-sans" });
const dmMono = DM_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-dm-mono",
});

export default function Layout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <div className={`${dmSans.variable} ${dmMono.variable} w-full`}>
      <WebLayout>{children}</WebLayout>
    </div>
  );
}
