import type { MetadataRoute } from "next";
import { publicBaseUrl } from "@/lib/seo";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: new URL("/sitemap.xml", publicBaseUrl()).href,
  };
}
