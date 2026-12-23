import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STATE_DIR = path.resolve(__dirname, '../data')
const STATE_FILE = path.join(STATE_DIR, 'ai-state.json')
const MAX_RECENT_EVENTS = 100

export const AI_FEATURE_DEFINITIONS = {
  pageGeneration: {
    key: 'pageGeneration',
    label: 'Page Generation (Prompt)',
    description: 'Generate editable builder pages from natural-language prompts.',
    endpoint: '/api/generate-from-prompt',
    nonAiAlternative: 'Start from a built-in page template or build manually in the Component Builder.',
  },
  designToCode: {
    key: 'designToCode',
    label: 'Design to Code (Image)',
    description: 'Convert uploaded desktop/mobile design screenshots into editable pages and JSX.',
    endpoint: '/api/generate',
    nonAiAlternative: 'Create a page manually using rows, columns, and components or import a JSON layout.',
  },
  themeGeneration: {
    key: 'themeGeneration',
    label: 'AI Theme Generator',
    description: 'Generate theme palettes, typography scales, and design tokens with AI.',
    endpoint: '/api/generate-theme',
    nonAiAlternative: 'Use built-in preset themes or create and customize a theme manually.',
  },
  pageAssistant: {
    key: 'pageAssistant',
    label: 'AI Page Assistant',
    description: 'Chat-based page refinement suggestions with previewable edits.',
    endpoint: '/api/analyze-page',
    nonAiAlternative: 'Edit element copy, colors, and styles directly in the Properties panel.',
  },
  pageReview: {
    key: 'pageReview',
    label: 'AI Page Review',
    description: 'Automated design, consistency, responsive, and accessibility review.',
    endpoint: '/api/analyze-page',
    nonAiAlternative: 'Preview across breakpoints and inspect styles manually in the builder.',
  },
}

export const AI_FEATURE_KEYS = Object.keys(AI_FEATURE_DEFINITIONS)

function parseEnvBoolean(name, fallback = true) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const normalized = String(raw).trim().toLowerCase()
  if (['0', 'false', 'no', 'off', 'disabled'].includes(normalized)) return false
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(normalized)) return true
  return fallback
}

function parseEnvNumber(name, fallback = 0) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const num = Number(raw)
  return Number.isFinite(num) && num >= 0 ? num : fallback
}

function getEnvDefaults() {
  return {
    enabled: parseEnvBoolean('AI_ENABLED', true),
    model: (process.env.AI_MODEL || 'gemini-3.6-flash').trim(),
    features: {
      pageGeneration: parseEnvBoolean('AI_FEATURE_PAGE_GENERATION', true),
      designToCode: parseEnvBoolean('AI_FEATURE_DESIGN_TO_CODE', true),
      themeGeneration: parseEnvBoolean('AI_FEATURE_THEME_GENERATION', true),
      pageAssistant: parseEnvBoolean('AI_FEATURE_PAGE_ASSISTANT', true),
      pageReview: parseEnvBoolean('AI_FEATURE_PAGE_REVIEW', true),
    },
    limits: {
      dailyRequestLimit: Math.floor(parseEnvNumber('AI_DAILY_REQUEST_LIMIT', 0)),
      monthlyTokenLimit: Math.floor(parseEnvNumber('AI_MONTHLY_TOKEN_LIMIT', 0)),
      monthlyBudgetUsd: Number(parseEnvNumber('AI_MONTHLY_BUDGET_USD', 0).toFixed(4)),
    },
    pricing: {
      inputCostPer1MTokens: parseEnvNumber('AI_INPUT_COST_PER_1M_TOKENS', 0.15),
      outputCostPer1MTokens: parseEnvNumber('AI_OUTPUT_COST_PER_1M_TOKENS', 0.6),
    },
  }
}

function getDateKeys(date = new Date()) {
  const iso = date.toISOString()
  return {
    dayKey: iso.slice(0, 10),
    monthKey: iso.slice(0, 7),
  }
}

function createEmptyFeatureStats() {
  return {
    requests: 0,
    failedRequests: 0,
    blockedRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  }
}

function createEmptyUsage() {
  const { dayKey, monthKey } = getDateKeys()
  return {
    dayKey,
    monthKey,
    today: {
      requests: 0,
      failedRequests: 0,
      blockedRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    },
    month: {
      requests: 0,
      failedRequests: 0,
      blockedRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    },
    lifetime: {
      requests: 0,
      failedRequests: 0,
      blockedRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    },
    byFeature: Object.fromEntries(AI_FEATURE_KEYS.map((key) => [key, createEmptyFeatureStats()])),
    recentEvents: [],
    lastResetAt: new Date().toISOString(),
  }
}

let memoryState = null

function ensureRolledUsage(usage) {
  const { dayKey, monthKey } = getDateKeys()
  const next = usage && typeof usage === 'object' ? usage : createEmptyUsage()

  if (!next.byFeature || typeof next.byFeature !== 'object') {
    next.byFeature = {}
  }
  for (const key of AI_FEATURE_KEYS) {
    if (!next.byFeature[key]) {
      next.byFeature[key] = createEmptyFeatureStats()
    }
  }
  if (!Array.isArray(next.recentEvents)) {
    next.recentEvents = []
  }

  if (next.dayKey !== dayKey) {
    next.dayKey = dayKey
    next.today = {
      requests: 0,
      failedRequests: 0,
      blockedRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    }
  }

  if (next.monthKey !== monthKey) {
    next.monthKey = monthKey
    next.month = {
      requests: 0,
      failedRequests: 0,
      blockedRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    }
  }

  return next
}

function loadState() {
  if (memoryState) {
    memoryState.usage = ensureRolledUsage(memoryState.usage)
    return memoryState
  }

  let parsed = null
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8')
      parsed = JSON.parse(raw)
    }
  } catch (error) {
    console.warn('Could not read persisted AI state, using defaults:', error?.message || error)
  }

  memoryState = {
    overrides: parsed?.overrides && typeof parsed.overrides === 'object' ? parsed.overrides : {},
    usage: ensureRolledUsage(parsed?.usage),
    updatedAt: parsed?.updatedAt || new Date().toISOString(),
  }
  return memoryState
}

function saveState(state) {
  state.updatedAt = new Date().toISOString()
  memoryState = state
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8')
  } catch (error) {
    // Graceful fallback for read-only serverless filesystems (e.g. Vercel)
    console.warn('Could not persist AI state to disk, keeping in memory:', error?.message || error)
  }
}

export function getAiConfig() {
  const defaults = getEnvDefaults()
  const state = loadState()
  const overrides = state.overrides || {}

  const features = {}
  for (const key of AI_FEATURE_KEYS) {
    features[key] = typeof overrides.features?.[key] === 'boolean'
      ? overrides.features[key]
      : defaults.features[key]
  }

  const limits = {
    dailyRequestLimit: typeof overrides.limits?.dailyRequestLimit === 'number'
      ? overrides.limits.dailyRequestLimit
      : defaults.limits.dailyRequestLimit,
    monthlyTokenLimit: typeof overrides.limits?.monthlyTokenLimit === 'number'
      ? overrides.limits.monthlyTokenLimit
      : defaults.limits.monthlyTokenLimit,
    monthlyBudgetUsd: typeof overrides.limits?.monthlyBudgetUsd === 'number'
      ? overrides.limits.monthlyBudgetUsd
      : defaults.limits.monthlyBudgetUsd,
  }

  const pricing = {
    inputCostPer1MTokens: typeof overrides.pricing?.inputCostPer1MTokens === 'number'
      ? overrides.pricing.inputCostPer1MTokens
      : defaults.pricing.inputCostPer1MTokens,
    outputCostPer1MTokens: typeof overrides.pricing?.outputCostPer1MTokens === 'number'
      ? overrides.pricing.outputCostPer1MTokens
      : defaults.pricing.outputCostPer1MTokens,
  }

  return {
    enabled: typeof overrides.enabled === 'boolean' ? overrides.enabled : defaults.enabled,
    model: typeof overrides.model === 'string' && overrides.model.trim()
      ? overrides.model.trim()
      : defaults.model,
    features,
    limits,
    pricing,
    updatedAt: state.updatedAt,
    providerConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
  }
}

export function getAiUsage() {
  const state = loadState()
  state.usage = ensureRolledUsage(state.usage)
  return state.usage
}

export function isLimitReached(config, usage) {
  const { limits } = config
  if (limits.dailyRequestLimit > 0 && usage.today.requests >= limits.dailyRequestLimit) {
    return {
      reached: true,
      limitType: 'dailyRequestLimit',
      message: `Daily AI request limit reached (${usage.today.requests}/${limits.dailyRequestLimit}).`,
    }
  }
  if (limits.monthlyTokenLimit > 0 && usage.month.totalTokens >= limits.monthlyTokenLimit) {
    return {
      reached: true,
      limitType: 'monthlyTokenLimit',
      message: `Monthly AI token limit reached (${usage.month.totalTokens.toLocaleString()}/${limits.monthlyTokenLimit.toLocaleString()}).`,
    }
  }
  if (limits.monthlyBudgetUsd > 0 && usage.month.estimatedCostUsd >= limits.monthlyBudgetUsd) {
    return {
      reached: true,
      limitType: 'monthlyBudgetUsd',
      message: `Monthly AI budget reached ($${usage.month.estimatedCostUsd.toFixed(4)}/$${limits.monthlyBudgetUsd.toFixed(2)}).`,
    }
  }
  return { reached: false, limitType: null, message: '' }
}

export function getAiStatusSnapshot() {
  const config = getAiConfig()
  const usage = getAiUsage()
  const limitStatus = isLimitReached(config, usage)

  let overallStatus = 'enabled'
  let overallReason = 'AI features are active and ready.'
  if (!config.enabled) {
    overallStatus = 'disabled'
    overallReason = 'AI features are currently disabled in configuration.'
  } else if (!config.providerConfigured) {
    overallStatus = 'unavailable'
    overallReason = 'AI service is unavailable because the server API key is not configured.'
  } else if (limitStatus.reached) {
    overallStatus = 'limit_reached'
    overallReason = limitStatus.message
  }

  const featureStatuses = {}
  for (const key of AI_FEATURE_KEYS) {
    const def = AI_FEATURE_DEFINITIONS[key]
    let status = 'enabled'
    let reason = 'Ready'
    if (!config.enabled) {
      status = 'disabled'
      reason = 'Global AI switch is turned off.'
    } else if (!config.features[key]) {
      status = 'disabled'
      reason = `${def.label} is disabled in AI settings.`
    } else if (!config.providerConfigured) {
      status = 'unavailable'
      reason = 'Server AI provider key is not configured.'
    } else if (limitStatus.reached) {
      status = 'limit_reached'
      reason = limitStatus.message
    }

    featureStatuses[key] = {
      ...def,
      enabled: config.features[key],
      available: status === 'enabled',
      status,
      reason,
      usage: usage.byFeature[key] || createEmptyFeatureStats(),
    }
  }

  const budgetPercent = config.limits.monthlyBudgetUsd > 0
    ? Math.min(100, Math.round((usage.month.estimatedCostUsd / config.limits.monthlyBudgetUsd) * 100))
    : 0
  const dailyRequestPercent = config.limits.dailyRequestLimit > 0
    ? Math.min(100, Math.round((usage.today.requests / config.limits.dailyRequestLimit) * 100))
    : 0
  const monthlyTokenPercent = config.limits.monthlyTokenLimit > 0
    ? Math.min(100, Math.round((usage.month.totalTokens / config.limits.monthlyTokenLimit) * 100))
    : 0

  return {
    overallStatus,
    overallReason,
    enabled: config.enabled,
    providerConfigured: config.providerConfigured,
    model: config.model,
    limitReached: limitStatus.reached,
    limitType: limitStatus.limitType,
    limits: config.limits,
    pricing: config.pricing,
    features: featureStatuses,
    usage: {
      dayKey: usage.dayKey,
      monthKey: usage.monthKey,
      today: usage.today,
      month: usage.month,
      lifetime: usage.lifetime,
      percentages: {
        monthlyBudgetUsd: budgetPercent,
        dailyRequestLimit: dailyRequestPercent,
        monthlyTokenLimit: monthlyTokenPercent,
      },
      lastResetAt: usage.lastResetAt,
    },
    updatedAt: config.updatedAt,
  }
}

export function updateAiConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('AI configuration payload must be an object.')
  }

  const state = loadState()
  const overrides = state.overrides && typeof state.overrides === 'object'
    ? { ...state.overrides }
    : {}

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      throw new Error('enabled must be a boolean.')
    }
    overrides.enabled = patch.enabled
  }

  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string' || !patch.model.trim() || patch.model.trim().length > 80) {
      throw new Error('model must be a non-empty string (max 80 chars).')
    }
    overrides.model = patch.model.trim()
  }

  if (patch.features !== undefined) {
    if (!patch.features || typeof patch.features !== 'object' || Array.isArray(patch.features)) {
      throw new Error('features must be an object.')
    }
    const nextFeatures = { ...(overrides.features || {}) }
    for (const key of Object.keys(patch.features)) {
      if (!AI_FEATURE_KEYS.includes(key)) continue
      if (typeof patch.features[key] !== 'boolean') {
        throw new Error(`features.${key} must be a boolean.`)
      }
      nextFeatures[key] = patch.features[key]
    }
    overrides.features = nextFeatures
  }

  if (patch.limits !== undefined) {
    if (!patch.limits || typeof patch.limits !== 'object' || Array.isArray(patch.limits)) {
      throw new Error('limits must be an object.')
    }
    const nextLimits = { ...(overrides.limits || {}) }
    for (const [key, isInt] of [
      ['dailyRequestLimit', true],
      ['monthlyTokenLimit', true],
      ['monthlyBudgetUsd', false],
    ]) {
      if (patch.limits[key] === undefined) continue
      const num = Number(patch.limits[key])
      if (!Number.isFinite(num) || num < 0) {
        throw new Error(`limits.${key} must be a non-negative number.`)
      }
      nextLimits[key] = isInt ? Math.floor(num) : Number(num.toFixed(4))
    }
    overrides.limits = nextLimits
  }

  if (patch.pricing !== undefined) {
    if (!patch.pricing || typeof patch.pricing !== 'object' || Array.isArray(patch.pricing)) {
      throw new Error('pricing must be an object.')
    }
    const nextPricing = { ...(overrides.pricing || {}) }
    for (const key of ['inputCostPer1MTokens', 'outputCostPer1MTokens']) {
      if (patch.pricing[key] === undefined) continue
      const num = Number(patch.pricing[key])
      if (!Number.isFinite(num) || num < 0) {
        throw new Error(`pricing.${key} must be a non-negative number.`)
      }
      nextPricing[key] = Number(num.toFixed(6))
    }
    overrides.pricing = nextPricing
  }

  state.overrides = overrides
  saveState(state)
  return getAiStatusSnapshot()
}

export function resetAiUsage() {
  const state = loadState()
  state.usage = createEmptyUsage()
  saveState(state)
  return getAiStatusSnapshot()
}

export function recordAiEvent({
  feature,
  userId = null,
  status = 'success',
  model = '',
  inputTokens = 0,
  outputTokens = 0,
  estimatedCostUsd = 0,
  errorCode = null,
  errorMessage = '',
}) {
  const state = loadState()
  const usage = ensureRolledUsage(state.usage)
  const featureKey = AI_FEATURE_KEYS.includes(feature) ? feature : 'pageGeneration'
  const safeInput = Math.max(0, Math.floor(Number(inputTokens) || 0))
  const safeOutput = Math.max(0, Math.floor(Number(outputTokens) || 0))
  const totalTokens = safeInput + safeOutput
  const safeCost = Math.max(0, Number(estimatedCostUsd) || 0)

  const featureStats = usage.byFeature[featureKey] || createEmptyFeatureStats()

  if (status === 'blocked') {
    usage.today.blockedRequests += 1
    usage.month.blockedRequests += 1
    usage.lifetime.blockedRequests += 1
    featureStats.blockedRequests += 1
  } else {
    usage.today.requests += 1
    usage.month.requests += 1
    usage.lifetime.requests += 1
    featureStats.requests += 1

    if (status === 'error') {
      usage.today.failedRequests += 1
      usage.month.failedRequests += 1
      usage.lifetime.failedRequests += 1
      featureStats.failedRequests += 1
    }

    usage.today.totalTokens += totalTokens
    usage.today.estimatedCostUsd = Number((usage.today.estimatedCostUsd + safeCost).toFixed(6))

    usage.month.inputTokens += safeInput
    usage.month.outputTokens += safeOutput
    usage.month.totalTokens += totalTokens
    usage.month.estimatedCostUsd = Number((usage.month.estimatedCostUsd + safeCost).toFixed(6))

    usage.lifetime.inputTokens += safeInput
    usage.lifetime.outputTokens += safeOutput
    usage.lifetime.totalTokens += totalTokens
    usage.lifetime.estimatedCostUsd = Number((usage.lifetime.estimatedCostUsd + safeCost).toFixed(6))

    featureStats.inputTokens += safeInput
    featureStats.outputTokens += safeOutput
    featureStats.totalTokens += totalTokens
    featureStats.estimatedCostUsd = Number((featureStats.estimatedCostUsd + safeCost).toFixed(6))
  }

  usage.byFeature[featureKey] = featureStats
  usage.recentEvents.unshift({
    id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    feature: featureKey,
    userId,
    status,
    model,
    inputTokens: safeInput,
    outputTokens: safeOutput,
    totalTokens,
    estimatedCostUsd: Number(safeCost.toFixed(6)),
    errorCode,
    errorMessage: errorMessage ? String(errorMessage).slice(0, 200) : '',
  })
  if (usage.recentEvents.length > MAX_RECENT_EVENTS) {
    usage.recentEvents.length = MAX_RECENT_EVENTS
  }

  state.usage = usage
  saveState(state)
  return { totalTokens, estimatedCostUsd: Number(safeCost.toFixed(6)) }
}
