import type { CheerioAPI } from 'cheerio'
import { fetchText } from '../fetcher'
import type { FetchResult } from '../fetcher'

export interface TechnicalResult {
  https: { enabled: boolean; issues: string[] }
  robotsTxt: { exists: boolean; blocksGooglebot: boolean; content: string | null; issues: string[] }
  sitemap: { exists: boolean; url: string | null; issues: string[] }
  canonical: { value: string | null; issues: string[] }
  redirects: { chain: string[]; count: number; issues: string[] }
  httpStatus: { code: number; issues: string[] }
}

export async function runTechnicalChecks(
  $: CheerioAPI,
  fetchResult: FetchResult,
  originalUrl: string
): Promise<TechnicalResult> {
  const base = new URL(fetchResult.finalUrl || originalUrl)
  const origin = `${base.protocol}//${base.host}`

  // HTTPS
  const httpsIssues: string[] = []
  if (!fetchResult.isHttps) httpsIssues.push('Site is not served over HTTPS')

  // Robots.txt
  const robotsRes = await fetchText(`${origin}/robots.txt`)
  const robotsIssues: string[] = []
  let blocksGooglebot = false
  if (!robotsRes.ok) {
    robotsIssues.push('robots.txt file not found')
  } else {
    if (robotsBlocksGooglebot(robotsRes.body)) {
      blocksGooglebot = true
      robotsIssues.push('robots.txt may be blocking all crawlers from the entire site')
    }
  }

  // Sitemap
  const sitemapIssues: string[] = []
  let sitemapExists = false
  let sitemapUrl: string | null = null
  for (const path of ['/sitemap.xml', '/sitemap_index.xml']) {
    const res = await fetchText(`${origin}${path}`)
    if (res.ok) {
      sitemapExists = true
      sitemapUrl = `${origin}${path}`
      break
    }
  }
  if (!sitemapExists) sitemapIssues.push('No XML sitemap found at common locations')

  // Canonical
  const canonicalValue = $('link[rel="canonical"]').attr('href') || null
  const canonicalIssues: string[] = []
  if (!canonicalValue) canonicalIssues.push('Missing canonical link tag')

  // Redirects
  const redirectIssues: string[] = []
  if (fetchResult.redirectChain.length > 2) {
    redirectIssues.push(`Long redirect chain detected (${fetchResult.redirectChain.length} hops)`)
  } else if (fetchResult.redirectChain.length > 0) {
    redirectIssues.push(`Page redirects ${fetchResult.redirectChain.length} time(s) before loading`)
  }

  // HTTP status
  const statusIssues: string[] = []
  if (fetchResult.status >= 400) {
    statusIssues.push(`Page returned HTTP error status ${fetchResult.status}`)
  } else if (fetchResult.status === 0) {
    statusIssues.push('Unable to determine HTTP status - the page may be unreachable')
  }

  return {
    https: { enabled: fetchResult.isHttps, issues: httpsIssues },
    robotsTxt: {
      exists: robotsRes.ok,
      blocksGooglebot,
      content: robotsRes.ok ? robotsRes.body.slice(0, 2000) : null,
      issues: robotsIssues,
    },
    sitemap: { exists: sitemapExists, url: sitemapUrl, issues: sitemapIssues },
    canonical: { value: canonicalValue, issues: canonicalIssues },
    redirects: {
      chain: fetchResult.redirectChain,
      count: fetchResult.redirectChain.length,
      issues: redirectIssues,
    },
    httpStatus: { code: fetchResult.status, issues: statusIssues },
  }
}

/**
 * True if robots.txt stops Googlebot crawling the whole site. Rules are read per group: a
 * Googlebot group wins over the "*" group, and blocking other bots (e.g. GPTBot) doesn't count.
 */
export function robotsBlocksGooglebot(body: string): boolean {
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = []
  let current: { agents: string[]; rules: Array<{ allow: boolean; path: string }> } | null = null
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'user-agent') {
      if (!current || current.rules.length) { current = { agents: [], rules: [] }; groups.push(current) }
      current.agents.push(value.toLowerCase())
    } else if ((key === 'allow' || key === 'disallow') && current) {
      current.rules.push({ allow: key === 'allow', path: value })
    }
  }
  const forAgent = (name: string) => groups.filter((g) => g.agents.includes(name))
  const applicable = forAgent('googlebot').length ? forAgent('googlebot') : forAgent('*')
  const rules = applicable.flatMap((g) => g.rules)
  const blocksRoot = rules.some((r) => !r.allow && r.path === '/')
  const allowsRoot = rules.some((r) => r.allow && (r.path === '/' || r.path === ''))
  return blocksRoot && !allowsRoot
}
