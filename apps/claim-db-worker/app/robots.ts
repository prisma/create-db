import type { MetadataRoute } from "next";

// Served as /robots.txt. Pages under /web/ create a temporary database when
// they open, and /api/ only answers the app's own requests, so both prefixes
// are disallowed. The bare /web path gets noindex from app/web/layout.tsx.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/web/", "/api/"],
    },
  };
}
