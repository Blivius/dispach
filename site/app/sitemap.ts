import type { MetadataRoute } from "next"
import { COMPARISONS } from "@/lib/compare"
import { siteUrl } from "@/lib/shared"
import { source } from "@/lib/source"

/** The landing page, the claim register, privacy and terms, the comparisons and every docs page, from the same source the sidebar reads. */
export default function sitemap(): MetadataRoute.Sitemap {
    return [
        { url: siteUrl, priority: 1 },
        { url: `${siteUrl}/evals`, priority: 0.8 },
        { url: `${siteUrl}/privacy`, priority: 0.3 },
        { url: `${siteUrl}/terms`, priority: 0.3 },
        ...Object.keys(COMPARISONS).map((id) => ({
            url: `${siteUrl}/compare/${id}`,
            priority: 0.8,
        })),
        ...source.getPages().map((page) => ({ url: `${siteUrl}${page.url}`, priority: 0.6 })),
    ]
}
