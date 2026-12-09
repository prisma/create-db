import type { Metadata } from "next";
import { Inter, Sora } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import { Navbar } from "../components/Navbar";
import { Footer } from "../components/Footer";
import { DropProvider } from "./contexts/DropContext";
import { Toaster } from "react-hot-toast";
import { PostHogProvider } from "@/components/PostHogProvider";

// Brand type: Sora for headings, Inter for everything else.
const sora = Sora({
  subsets: ["latin"],
  variable: "--font-sora",
});

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

// One description for search and link previews; the preview title matches
// the home page headline.
const DESCRIPTION =
  "Create a temporary Postgres database in seconds, in your browser or with npx create-db. No account, card or config. Claim it to keep it for free.";

export const metadata: Metadata = {
  metadataBase: new URL("https://create-db.prisma.io/"),
  title: "Free, instant Prisma Postgres database | npx create-db",
  description: DESCRIPTION,
  openGraph: {
    title: "Get a free, instant Prisma Postgres database",
    description: DESCRIPTION,
    images: ["/og-card.png"],
    type: "website",
    url: "https://create-db.prisma.io/",
  },
  twitter: {
    card: "summary_large_image",
    title: "Get a free, instant Prisma Postgres database",
    description: DESCRIPTION,
    images: ["/og-card.png"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${sora.variable} ${inter.variable}`}
      style={{ colorScheme: "light" }}
    >
      <body className="min-h-screen w-full p-0">
        <Script
          async
          src="https://cdn.tolt.io/tolt.js"
          data-tolt="fda67739-7ed0-42d2-b716-6da0edbec191"
        />
        <Toaster toastOptions={{ duration: 4000 }} />
        <PostHogProvider>
          <DropProvider>
            <div className="mx-auto flex min-h-screen w-full flex-col items-center">
              <Navbar />
              {children}
              <Footer />
            </div>
          </DropProvider>
        </PostHogProvider>
      </body>
    </html>
  );
}
