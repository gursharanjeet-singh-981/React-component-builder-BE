import {
  AI_FEATURE_DEFINITIONS,
  getAiConfig,
  getAiUsage,
  isLimitReached,
  recordAiEvent,
} from './ai-config.js'

const DANGEROUS_JSX_PATTERNS = [
  { pattern: /<script\b/i, reason: 'Generated code contains a <script> tag.' },
  { pattern: /\bjavascript\s*:/i, reason: 'Generated code contains a javascript: URL.' },
  { pattern: /\beval\s*\(/i, reason: 'Generated code uses eval().' },
  { pattern: /\bnew\s+Function\s*\(/i, reason: 'Generated code uses new Function().' },
  { pattern: /\bdangerouslySetInnerHTML\b/i, reason: 'Generated code uses dangerouslySetInnerHTML.' },
  { pattern: /\bdocument\.write\s*\(/i, reason: 'Generated code uses document.write().' },
  { pattern: /\.innerHTML\s*=/i, reason: 'Generated code mutates innerHTML directly.' },
]

const UNSAFE_URL_PATTERN = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/i
const UNSAFE_PROP_NAMES = new Set([
  'dangerouslySetInnerHTML',
  'innerHTML',
  'outerHTML',
  'onClick',
  'onLoad',
  'onError',
  'onMouseOver',
  'onFocus',
  'onSubmit',
])
const MAX_JSX_LENGTH = 200_000

export function checkAiFeatureAccess(featureKey, { userId = null } = {}) {
  const config = getAiConfig()
  const usage = getAiUsage()
  const def = AI_FEATURE_DEFINITIONS[featureKey] || {
    key: featureKey,
    label: 'AI Feature',
    nonAiAlternative: 'Continue using the manual builder or built-in templates.',
  }

  if (!config.enabled) {
    recordAiEvent({
      feature: featureKey,
      userId,
      status: 'blocked',
      model: config.model,
      errorCode: 'AI_DISABLED',
      errorMessage: 'Global AI switch is disabled.',
    })
    return {
      allowed: false,
      httpStatus: 403,
      body: {
        error: {
          code: 'AI_DISABLED',
          message: 'AI features are currently disabled. You can switch to manual editing or built-in templates without losing your work.',
          feature: featureKey,
          status: 'disabled',
          nonAiAlternative: def.nonAiAlternative,
        },
      },
    }
  }

  if (!config.features[featureKey]) {
    recordAiEvent({
      feature: featureKey,
      userId,
      status: 'blocked',
      model: config.model,
      errorCode: 'AI_FEATURE_DISABLED',
      errorMessage: `${def.label} is disabled.`,
    })
    return {
      allowed: false,
      httpStatus: 403,
      body: {
        error: {
          code: 'AI_FEATURE_DISABLED',
          message: `${def.label} is currently disabled. ${def.nonAiAlternative}`,
          feature: featureKey,
          status: 'disabled',
          nonAiAlternative: def.nonAiAlternative,
        },
      },
    }
  }

  if (!config.providerConfigured) {
    recordAiEvent({
      feature: featureKey,
      userId,
      status: 'blocked',
      model: config.model,
      errorCode: 'AI_UNAVAILABLE',
      errorMessage: 'GEMINI_API_KEY is not configured.',
    })
    return {
      allowed: false,
      httpStatus: 503,
      body: {
        error: {
          code: 'AI_UNAVAILABLE',
          message: `AI service is temporarily unavailable (provider API key not configured). ${def.nonAiAlternative}`,
          feature: featureKey,
          status: 'unavailable',
          nonAiAlternative: def.nonAiAlternative,
        },
      },
    }
  }

  const limitCheck = isLimitReached(config, usage)
  if (limitCheck.reached) {
    recordAiEvent({
      feature: featureKey,
      userId,
      status: 'blocked',
      model: config.model,
      errorCode: 'AI_LIMIT_REACHED',
      errorMessage: limitCheck.message,
    })
    return {
      allowed: false,
      httpStatus: 429,
      body: {
        error: {
          code: 'AI_LIMIT_REACHED',
          limitType: limitCheck.limitType,
          message: `${limitCheck.message} ${def.nonAiAlternative}`,
          feature: featureKey,
          status: 'limit_reached',
          nonAiAlternative: def.nonAiAlternative,
          usage: {
            todayRequests: usage.today.requests,
            monthTokens: usage.month.totalTokens,
            monthCostUsd: usage.month.estimatedCostUsd,
          },
          limits: config.limits,
        },
      },
    }
  }

  return { allowed: true, config, usage }
}

export function estimateTokenUsage({
  interaction = null,
  promptText = '',
  imageCount = 0,
  outputText = '',
} = {}) {
  const usageMeta = interaction?.usageMetadata || interaction?.usage || null
  const realInput = Number(
    usageMeta?.promptTokenCount
      ?? usageMeta?.input_tokens
      ?? usageMeta?.inputTokens,
  )
  const realOutput = Number(
    usageMeta?.candidatesTokenCount
      ?? usageMeta?.output_tokens
      ?? usageMeta?.outputTokens,
  )

  if (Number.isFinite(realInput) && realInput >= 0 && Number.isFinite(realOutput) && realOutput >= 0) {
    return {
      inputTokens: Math.ceil(realInput),
      outputTokens: Math.ceil(realOutput),
      estimated: false,
    }
  }

  const textInputTokens = Math.ceil((String(promptText || '').length) / 4)
  const imageInputTokens = Math.max(0, Number(imageCount) || 0) * 258
  const outputTokens = Math.ceil((String(outputText || '').length) / 4)
  return {
    inputTokens: Math.max(1, textInputTokens + imageInputTokens),
    outputTokens: Math.max(1, outputTokens),
    estimated: true,
  }
}

export function calculateCostUsd(inputTokens, outputTokens, pricing) {
  const inputRate = Number(pricing?.inputCostPer1MTokens ?? 0.15)
  const outputRate = Number(pricing?.outputCostPer1MTokens ?? 0.6)
  const cost = (Math.max(0, inputTokens) / 1_000_000) * inputRate
    + (Math.max(0, outputTokens) / 1_000_000) * outputRate
  return Number(cost.toFixed(6))
}

export function recordAiCallResult({
  feature,
  userId = null,
  config,
  interaction = null,
  promptText = '',
  imageCount = 0,
  outputText = '',
  status = 'success',
  errorCode = null,
  errorMessage = '',
}) {
  const tokens = estimateTokenUsage({ interaction, promptText, imageCount, outputText })
  const estimatedCostUsd = status === 'error' && !outputText
    ? calculateCostUsd(tokens.inputTokens, 0, config?.pricing)
    : calculateCostUsd(tokens.inputTokens, tokens.outputTokens, config?.pricing)

  recordAiEvent({
    feature,
    userId,
    status,
    model: config?.model || 'gemini-3.6-flash',
    inputTokens: tokens.inputTokens,
    outputTokens: status === 'error' && !outputText ? 0 : tokens.outputTokens,
    estimatedCostUsd,
    errorCode,
    errorMessage,
  })

  return {
    feature,
    model: config?.model || 'gemini-3.6-flash',
    inputTokens: tokens.inputTokens,
    outputTokens: status === 'error' && !outputText ? 0 : tokens.outputTokens,
    totalTokens: tokens.inputTokens + (status === 'error' && !outputText ? 0 : tokens.outputTokens),
    tokensEstimated: tokens.estimated,
    estimatedCostUsd,
  }
}

export function validateGeneratedJsx(code) {
  const errors = []
  const warnings = []

  if (typeof code !== 'string' || !code.trim()) {
    errors.push('Generated JSX code is empty.')
    return { valid: false, errors, warnings }
  }

  if (code.length > MAX_JSX_LENGTH) {
    errors.push(`Generated JSX exceeds the maximum allowed size (${MAX_JSX_LENGTH} characters).`)
  }

  for (const { pattern, reason } of DANGEROUS_JSX_PATTERNS) {
    if (pattern.test(code)) {
      errors.push(reason)
    }
  }

  if (!/\b(?:export\s+default|function\s+[A-Z]|const\s+[A-Z]\w*\s*=)/.test(code)) {
    warnings.push('Generated code may not define a standard React component export.')
  }

  if (!/return\s*\(?[\s\n]*</.test(code) && !/=>\s*\(?[\s\n]*</.test(code)) {
    warnings.push('Generated code may not return valid JSX markup.')
  }

  const openBraces = (code.match(/{/g) || []).length
  const closeBraces = (code.match(/}/g) || []).length
  if (openBraces !== closeBraces) {
    warnings.push('Generated code appears to have unbalanced curly braces.')
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  }
}

export function sanitizeGeneratedLayout(layout) {
  const warnings = []
  let removedUnsafeProps = 0
  let clearedUnsafeUrls = 0

  const sanitizeObject = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj
    const clean = {}
    for (const [key, value] of Object.entries(obj)) {
      if (UNSAFE_PROP_NAMES.has(key) || /^on[A-Z]/.test(key)) {
        removedUnsafeProps += 1
        continue
      }
      if (typeof value === 'string') {
        if (['src', 'href', 'link', 'url', 'image'].includes(key) && UNSAFE_URL_PATTERN.test(value)) {
          clearedUnsafeUrls += 1
          clean[key] = ''
          continue
        }
        if (/<script\b/i.test(value)) {
          removedUnsafeProps += 1
          clean[key] = value.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').trim()
          continue
        }
      } else if (key === 'linkUrls' && value && typeof value === 'object' && !Array.isArray(value)) {
        const cleanUrls = {}
        for (const [label, url] of Object.entries(value)) {
          if (typeof url === 'string' && !UNSAFE_URL_PATTERN.test(url)) {
            cleanUrls[label] = url
          } else {
            clearedUnsafeUrls += 1
          }
        }
        clean[key] = cleanUrls
        continue
      }
      clean[key] = value
    }
    return clean
  }

  const rows = (layout.rows || []).map((row) => ({
    ...row,
    cols: (row.cols || []).map((col) => ({
      ...col,
      elements: (col.elements || []).map((el) => sanitizeObject(el)),
    })),
  }))

  if (removedUnsafeProps > 0) {
    warnings.push(`Removed ${removedUnsafeProps} unsafe attribute(s) or script fragment(s) from AI output.`)
  }
  if (clearedUnsafeUrls > 0) {
    warnings.push(`Cleared ${clearedUnsafeUrls} unsafe URL(s) from AI output.`)
  }

  return {
    layout: { ...layout, rows },
    validation: {
      valid: true,
      errors: [],
      warnings,
    },
  }
}

export function validateThemeVariations(variations) {
  const warnings = []
  const hexPattern = /^#[0-9a-f]{6}$/i
  for (const variation of variations || []) {
    const colors = variation?.configJson?.colors || {}
    for (const [token, value] of Object.entries(colors)) {
      if (typeof value !== 'string' || !hexPattern.test(value)) {
        warnings.push(`Theme "${variation.name}" had an invalid color token for ${token}.`)
      }
    }
  }
  return {
    valid: Array.isArray(variations) && variations.length > 0,
    errors: [],
    warnings,
  }
}
