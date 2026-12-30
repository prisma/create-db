import type { MetadataRoute } from "next";

// Served as /robots.txt. Pages under /web/ create a temporary database when
// they open, /api/ only answers the app's own requests, and a page under
// /keep/ is for the one person who got its link by email, so these prefixes
// are disallowed. The bare /web path gets noindex from app/web/layout.tsx.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/web/", "/api/", "/keep/"],
    },
  };
}
