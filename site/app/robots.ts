import type { MetadataRoute } from "next"
import { siteUrl } from "@/lib/shared"

/**
 * Everything is public, to every crawler: search engines, the answer engines' search crawlers
 * (OAI-SearchBot, PerplexityBot, Claude-SearchBot) and the training crawlers alike, because an
 * open-source runtime wants models to know how it works. The sitemap is how they find every page.
 */
export default function robots(): MetadataRoute.Robots {
    return { rules: { userAgent: "*", allow: "/" }, sitemap: `${siteUrl}/sitemap.xml` }
}
