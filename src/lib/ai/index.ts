import type { AuditData } from '../audit'
import type { Recommendation } from '../recommendations'
import { scoreLabel } from '../scoring'

export interface AISummary {
  executiveSummary: string
  biggestOpportunities: string[]
  priorityActionPlan: string[]
  expectedImprovements: string
}

const CLAUDE_MODEL = 'claude-opus-5-5'

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['executiveSummary', 'biggestOpportunities', 'priorityActionPlan', 'expectedImprovements'],
  properties: {
    executiveSummary: { type: 'string' },
    biggestOpportunities: { type: 'array', items: { type: 'string' } },
    priorityActionPlan: { type: 'array', items: { type: 'string' } },
    expectedImprovements: { type: 'string' },
  },
} as const

const SYSTEM_PROMPT = `You are an SEO consultant at Bryant Digital Solutions, a small web agency in Dorset, writing the summary at the top of a free website audit for a small business owner.

Write in plain British English for someone who is not technical: warm, direct and specific to their results. Explain each point in terms of what it means for being found on Google or getting enquiries, not in jargon.

Rules:
- Use only the scores and issues you are given. Never invent problems, numbers, rankings, traffic figures or competitors.
- Do not promise outcomes or timescales as certain. Say what fixing the issues typically helps with.
- No hype, no exclamation marks, no sales pitch for Bryant Digital Solutions.
- executiveSummary: 2 to 3 sentences on where the site stands overall and the single most important thing holding it back.
- biggestOpportunities: 3 or 4 short points, each naming a specific issue and why it matters.
- priorityActionPlan: 3 to 5 short steps in the order to do them, most important and easiest wins first. Do not number them.
- expectedImprovements: 1 to 2 sentences on the realistic benefit of fixing these issues.`

function auditFacts(data: AuditData, recommendations: Recommendation[], businessName: string) {
  const issues = recommendations
    .slice(0, 10)
    .map((r) => `- [${r.impact} impact, ${r.difficulty} to fix] ${r.title}: ${r.description} Why it matters: ${r.whyItMatters}`)
    .join('\n')
  return `Business: ${businessName}
Website: ${data.finalUrl || data.url}
Overall score: ${data.scores.overall}/100 (${scoreLabel(data.scores.overall)})
Category scores: Technical ${data.scores.technical}, On-page ${data.scores.onPage}, Performance ${data.scores.performance}, Local SEO ${data.scores.local}, Accessibility ${data.scores.accessibility}
${data.fetchError ? `Note: the page could not be fully loaded (${data.fetchError}).\n` : ''}
Issues found, most important first:
${issues || '- No significant issues were found.'}`
}

function isSummary(value: unknown): value is AISummary {
  const v = value as AISummary
  return Boolean(v) && typeof v.executiveSummary === 'string' && v.executiveSummary.trim().length > 0 &&
    Array.isArray(v.biggestOpportunities) && v.biggestOpportunities.every((x) => typeof x === 'string') &&
    Array.isArray(v.priorityActionPlan) && v.priorityActionPlan.every((x) => typeof x === 'string') &&
    typeof v.expectedImprovements === 'string'
}

export async function claudeSummary(apiKey: string, data: AuditData, recommendations: Recommendation[], businessName: string): Promise<AISummary> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic({ apiKey, maxRetries: 1, timeout: 45_000 })
  const response = await client.beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: auditFacts(data, recommendations, businessName) }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SUMMARY_SCHEMA } },
  })
  if (response.stop_reason === 'refusal') throw new Error('Claude declined to summarise this audit')
  if (response.stop_reason === 'max_tokens') throw new Error('Claude summary was cut off')
  const block = response.content.find((item) => item.type === 'text')
  if (!block || block.type !== 'text') throw new Error('Claude returned no summary')
  const parsed = JSON.parse(block.text)
  if (!isSummary(parsed)) throw new Error('Claude returned an incomplete summary')
  return {
    executiveSummary: parsed.executiveSummary.trim(),
    biggestOpportunities: parsed.biggestOpportunities.map((x) => x.trim()).filter(Boolean).slice(0, 4),
    priorityActionPlan: parsed.priorityActionPlan.map((x) => x.trim().replace(/^\d+[.)]\s*/, '')).filter(Boolean).slice(0, 5),
    expectedImprovements: parsed.expectedImprovements.trim(),
  }
}

/** Claude writes the summary; OpenAI is a backup while its key is still set; the rule-based text is the last resort. */
export async function generateAISummary(
  data: AuditData,
  recommendations: Recommendation[],
  businessName: string
): Promise<AISummary> {
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      return await claudeSummary(process.env.ANTHROPIC_API_KEY, data, recommendations, businessName)
    } catch (error) {
      console.error('Claude audit summary failed', error instanceof Error ? error.message : error)
    }
  }
  if (process.env.OPENAI_API_KEY) {
    try {
      return await openAISummary(process.env.OPENAI_API_KEY, data, recommendations, businessName)
    } catch (error) {
      console.error('OpenAI audit summary failed', error instanceof Error ? error.message : error)
    }
  }
  return ruleBasedSummary(data, recommendations, businessName)
}

async function openAISummary(apiKey: string, data: AuditData, recommendations: Recommendation[], businessName: string): Promise<AISummary> {
  const { default: OpenAI } = await import('openai')
  const client = new OpenAI({ apiKey })
  const completion = await client.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: `${SYSTEM_PROMPT}\n\nRespond with strict JSON with keys executiveSummary, biggestOpportunities, priorityActionPlan, expectedImprovements.` },
      { role: 'user', content: auditFacts(data, recommendations, businessName) },
    ],
    temperature: 0.6,
    response_format: { type: 'json_object' },
  })
  const parsed = JSON.parse(completion.choices[0]?.message?.content || '{}')
  if (!isSummary(parsed)) throw new Error('OpenAI returned an incomplete summary')
  return parsed
}

function ruleBasedSummary(
  data: AuditData,
  recommendations: Recommendation[],
  businessName: string
): AISummary {
  const label = scoreLabel(data.scores.overall)
  const highImpact = recommendations.filter((r) => r.impact === 'High')

  const executiveSummary = `${businessName}'s website scored ${data.scores.overall}/100, which is rated "${label}". ${
    highImpact.length > 0
      ? `We identified ${highImpact.length} high-impact issue${highImpact.length === 1 ? '' : 's'} that are likely holding back search visibility.`
      : 'The site is in solid shape overall, with only minor improvements recommended.'
  } Addressing the recommendations below can meaningfully improve organic search performance.`

  const biggestOpportunities = (highImpact.length > 0 ? highImpact : recommendations)
    .slice(0, 4)
    .map((r) => r.title)

  const priorityActionPlan = recommendations.slice(0, 5).map((r, i) => `${i + 1}. ${r.title}`)

  const expectedImprovements =
    'Implementing these recommendations typically improves search rankings, click-through rates, and site usability within 4-12 weeks, depending on competition and how quickly changes are deployed.'

  return { executiveSummary, biggestOpportunities, priorityActionPlan, expectedImprovements }
}
