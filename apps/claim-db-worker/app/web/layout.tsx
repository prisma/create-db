import type { Metadata } from "next";
import WebLayout from "./WebLayoutClient";

// Opening a /web page creates a temporary database for the visitor, so these
// pages stay out of search results. app/robots.ts also disallows /web/.
export const metadata: Metadata = {
  robots: { index: false },
};

export default function Layout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return <WebLayout>{children}</WebLayout>;
}
