import { GoogleGenAI } from '@google/genai'
import {
  checkAiFeatureAccess,
  recordAiCallResult,
  validateThemeVariations,
} from '../server/src/ai-guardrails.js'

const allowedStyles = new Set(['auto', 'corporate', 'minimal', 'luxury', 'modern', 'colorful'])
const allowedHoverEffects = new Set(['scale', 'lift', 'glow', 'darken', 'none'])
const allowedFontWeights = new Set([100, 300, 400, 500, 600, 700, 800])
const hexColorPattern = /^#[0-9a-f]{6}$/i
const unitPattern = /^-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|%)$/
const maxPromptLength = 4000

const DEFAULT_CONFIG = {
  colors: {
    primary: '#2563eb',
    secondary: '#7c3aed',
    accent: '#06b6d4',
    background: '#ffffff',
    surface: '#f8fafc',
    text: '#0f172a',
    textMuted: '#64748b',
    border: '#e2e8f0',
  },
  typography: {
    fontFamily: 'Inter',
    fontSource: 'google',
    fonts: {
      primary: 'Inter',
      secondary: 'Inter',
      heading: 'Inter',
      body: 'Inter',
      button: 'Inter',
      link: 'Inter',
    },
    sizes: {
      xs: '12px',
      sm: '14px',
      base: '16px',
      lg: '18px',
      xl: '20px',
      '2xl': '24px',
      '3xl': '30px',
      h1: '36px',
      h2: '30px',
      h3: '24px',
      h4: '20px',
      h5: '18px',
      h6: '16px',
      bodyLarge: '18px',
      bodyMedium: '16px',
      bodySmall: '14px',
      caption: '12px',
      label: '14px',
      button: '14px',
      paragraph: '16px',
      primaryButton: '14px',
      secondaryButton: '14px',
      link: '14px',
    },
    weights: [400, 500, 600, 700],
    fontWeights: { heading: 700, body: 400, button: 600 },
    textStyles: {
      h1: { lineHeight: 1.2, letterSpacing: '-0.5px', fontStyle: 'normal', fontWeight: 700 },
      h2: { lineHeight: 1.25, letterSpacing: '-0.25px', fontStyle: 'normal', fontWeight: 700 },
      h3: { lineHeight: 1.3, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 600 },
      h4: { lineHeight: 1.35, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 600 },
      h5: { lineHeight: 1.4, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 600 },
      h6: { lineHeight: 1.4, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 600 },
      paragraph: { lineHeight: 1.5, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 400 },
      primaryButton: { lineHeight: 1.2, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 600 },
      secondaryButton: { lineHeight: 1.2, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 500 },
      link: { lineHeight: 1.4, letterSpacing: '0px', fontStyle: 'normal', fontWeight: 500 },
    },
    lineHeight: 1.5,
    letterSpacing: '0px',
    textTransform: 'none',
    textDecoration: 'none',
    fontStyle: 'normal',
    customTokens: {},
  },
  spacing: {
    none: '0px',
    base: '8px',
    xs: '4px',
    sm: '8px',
    md: '16px',
    lg: '24px',
    xl: '32px',
    '2xl': '48px',
    containerPadding: '24px',
    section: '48px',
    componentGap: '16px',
    gridGap: '16px',
  },
  borderRadius: {
    none: '0px',
    xs: '2px',
    sm: '4px',
    md: '8px',
    lg: '16px',
    xl: '24px',
    full: '9999px',
  },
  shadows: {
    none: 'none',
    sm: '0 1px 2px 0 rgba(15, 23, 42, 0.05)',
    md: '0 4px 6px -1px rgba(15, 23, 42, 0.1), 0 2px 4px -2px rgba(15, 23, 42, 0.06)',
    lg: '0 10px 15px -3px rgba(15, 23, 42, 0.1), 0 4px 6px -4px rgba(15, 23, 42, 0.05)',
    xl: '0 20px 25px -5px rgba(15, 23, 42, 0.12), 0 8px 10px -6px rgba(15, 23, 42, 0.05)',
  },
  layout: {
    contentWidth: '1140px',
    sectionPaddingY: '48px',
    sectionPaddingX: '24px',
    elementGap: '16px',
  },
  components: {
    button: {
      borderRadius: '8px',
      paddingX: '16px',
      paddingY: '10px',
      borderWidth: '0px',
      shadow: 'none',
      hoverScale: '1.02',
      hoverEffect: 'scale',
      transitionDuration: '150ms',
    },
    card: {
      borderRadius: '12px',
      padding: '20px',
      borderWidth: '1px',
      shadow: 'sm',
      hoverEffect: 'none',
    },
    input: {
      borderRadius: '6px',
      paddingX: '12px',
      paddingY: '8px',
      borderWidth: '1px',
    },
    form: {
      gap: '16px',
      padding: '24px',
      borderRadius: '12px',
      labelWeight: 500,
    },
  },
  customCss: '',
  configGroups: [],
  configGroup: {},
  configStyles: [],
}

function parseJsonResponse(text) {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  return JSON.parse(cleaned)
}

function pickHex(value, fallback) {
  if (typeof value === 'string' && hexColorPattern.test(value.trim())) {
    return value.trim().toLowerCase()
  }
  return fallback
}

function pickUnit(value, fallback, allowEm = true) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `${value}px`
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (unitPattern.test(trimmed)) {
      if (!allowEm && trimmed.endsWith('em') && !trimmed.endsWith('rem')) {
        return fallback
      }
      return trimmed
    }
  }
  return fallback
}

function pickWeight(value, fallback) {
  const num = Number(value)
  if (allowedFontWeights.has(num)) return num
  if (Number.isFinite(num)) {
    const closest = [100, 300, 400, 500, 600, 700, 800].reduce((prev, curr) =>
      Math.abs(curr - num) < Math.abs(prev - num) ? curr : prev,
    )
    return closest
  }
  return fallback
}

function pickLineHeight(value, fallback) {
  const num = Number(value)
  if (Number.isFinite(num) && num >= 0.8 && num <= 3) return Number(num.toFixed(2))
  return fallback
}

function pickFont(value, fallback) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim().replace(/['"]/g, '').split(',')[0].trim() || fallback
  }
  return fallback
}

function normalizeGeneratedConfig(rawConfig) {
  const src = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {}
  const srcColors = src.colors && typeof src.colors === 'object' ? src.colors : {}
  const srcTypo = src.typography && typeof src.typography === 'object' ? src.typography : {}
  const srcFonts = srcTypo.fonts && typeof srcTypo.fonts === 'object' ? srcTypo.fonts : {}
  const srcSizes = srcTypo.sizes && typeof srcTypo.sizes === 'object' ? srcTypo.sizes : {}
  const srcWeights = srcTypo.fontWeights && typeof srcTypo.fontWeights === 'object' ? srcTypo.fontWeights : {}
  const srcTextStyles = srcTypo.textStyles && typeof srcTypo.textStyles === 'object' ? srcTypo.textStyles : {}
  const srcSpacing = src.spacing && typeof src.spacing === 'object' ? src.spacing : {}
  const srcRadius = src.borderRadius && typeof src.borderRadius === 'object' ? src.borderRadius : {}
  const srcShadows = src.shadows && typeof src.shadows === 'object' ? src.shadows : {}
  const srcLayout = src.layout && typeof src.layout === 'object' ? src.layout : {}
  const srcComps = src.components && typeof src.components === 'object' ? src.components : {}
  const srcBtn = srcComps.button && typeof srcComps.button === 'object' ? srcComps.button : {}
  const srcCard = srcComps.card && typeof srcComps.card === 'object' ? srcComps.card : {}
  const srcInput = srcComps.input && typeof srcComps.input === 'object' ? srcComps.input : {}
  const srcForm = srcComps.form && typeof srcComps.form === 'object' ? srcComps.form : {}

  const primaryFont = pickFont(srcFonts.primary || srcTypo.fontFamily, DEFAULT_CONFIG.typography.fontFamily)
  const headingFont = pickFont(srcFonts.heading, primaryFont)
  const bodyFont = pickFont(srcFonts.body, primaryFont)
  const buttonFont = pickFont(srcFonts.button, bodyFont)
  const linkFont = pickFont(srcFonts.link, bodyFont)
  const secondaryFont = pickFont(srcFonts.secondary, headingFont)

  const normalizedSizes = {}
  for (const [k, defVal] of Object.entries(DEFAULT_CONFIG.typography.sizes)) {
    normalizedSizes[k] = pickUnit(srcSizes[k], defVal, true)
  }

  const normalizedTextStyles = {}
  for (const [k, defStyle] of Object.entries(DEFAULT_CONFIG.typography.textStyles)) {
    const rawStyle = srcTextStyles[k] && typeof srcTextStyles[k] === 'object' ? srcTextStyles[k] : {}
    normalizedTextStyles[k] = {
      lineHeight: pickLineHeight(rawStyle.lineHeight, defStyle.lineHeight),
      letterSpacing: pickUnit(rawStyle.letterSpacing, defStyle.letterSpacing, true),
      fontStyle: ['normal', 'italic', 'oblique'].includes(rawStyle.fontStyle) ? rawStyle.fontStyle : defStyle.fontStyle,
      fontWeight: pickWeight(rawStyle.fontWeight, defStyle.fontWeight),
    }
  }

  const normalizedSpacing = {}
  for (const [k, defVal] of Object.entries(DEFAULT_CONFIG.spacing)) {
    normalizedSpacing[k] = pickUnit(srcSpacing[k], defVal, false)
  }

  const normalizedRadius = {}
  for (const [k, defVal] of Object.entries(DEFAULT_CONFIG.borderRadius)) {
    normalizedRadius[k] = pickUnit(srcRadius[k], defVal, true)
  }

  const normalizedShadows = {}
  for (const [k, defVal] of Object.entries(DEFAULT_CONFIG.shadows)) {
    normalizedShadows[k] = typeof srcShadows[k] === 'string' && srcShadows[k].trim() && !/[;{}<>]/.test(srcShadows[k])
      ? srcShadows[k].trim()
      : defVal
  }

  return {
    colors: {
      primary: pickHex(srcColors.primary, DEFAULT_CONFIG.colors.primary),
      secondary: pickHex(srcColors.secondary, DEFAULT_CONFIG.colors.secondary),
      accent: pickHex(srcColors.accent, DEFAULT_CONFIG.colors.accent),
      background: pickHex(srcColors.background, DEFAULT_CONFIG.colors.background),
      surface: pickHex(srcColors.surface, DEFAULT_CONFIG.colors.surface),
      text: pickHex(srcColors.text, DEFAULT_CONFIG.colors.text),
      textMuted: pickHex(srcColors.textMuted, DEFAULT_CONFIG.colors.textMuted),
      border: pickHex(srcColors.border, DEFAULT_CONFIG.colors.border),
    },
    typography: {
      ...DEFAULT_CONFIG.typography,
      fontFamily: primaryFont,
      fontSource: 'google',
      fonts: {
        primary: primaryFont,
        secondary: secondaryFont,
        heading: headingFont,
        body: bodyFont,
        button: buttonFont,
        link: linkFont,
      },
      sizes: normalizedSizes,
      fontWeights: {
        heading: pickWeight(srcWeights.heading, normalizedTextStyles.h1.fontWeight),
        body: pickWeight(srcWeights.body, normalizedTextStyles.paragraph.fontWeight),
        button: pickWeight(srcWeights.button, normalizedTextStyles.primaryButton.fontWeight),
      },
      textStyles: normalizedTextStyles,
      lineHeight: pickLineHeight(srcTypo.lineHeight, DEFAULT_CONFIG.typography.lineHeight),
      letterSpacing: pickUnit(srcTypo.letterSpacing, DEFAULT_CONFIG.typography.letterSpacing, true),
    },
    spacing: normalizedSpacing,
    borderRadius: normalizedRadius,
    shadows: normalizedShadows,
    layout: {
      contentWidth: pickUnit(srcLayout.contentWidth, DEFAULT_CONFIG.layout.contentWidth, false),
      sectionPaddingY: pickUnit(srcLayout.sectionPaddingY, DEFAULT_CONFIG.layout.sectionPaddingY, false),
      sectionPaddingX: pickUnit(srcLayout.sectionPaddingX, DEFAULT_CONFIG.layout.sectionPaddingX, false),
      elementGap: pickUnit(srcLayout.elementGap, DEFAULT_CONFIG.layout.elementGap, false),
    },
    components: {
      button: {
        borderRadius: pickUnit(srcBtn.borderRadius, normalizedRadius.md, true),
        paddingX: pickUnit(srcBtn.paddingX, DEFAULT_CONFIG.components.button.paddingX, true),
        paddingY: pickUnit(srcBtn.paddingY, DEFAULT_CONFIG.components.button.paddingY, true),
        borderWidth: pickUnit(srcBtn.borderWidth, DEFAULT_CONFIG.components.button.borderWidth, true),
        shadow: ['none', 'sm', 'md', 'lg', 'xl'].includes(srcBtn.shadow) ? srcBtn.shadow : 'none',
        hoverScale: typeof srcBtn.hoverScale === 'string' && /^\d+(?:\.\d+)?$/.test(srcBtn.hoverScale.trim())
          ? srcBtn.hoverScale.trim()
          : DEFAULT_CONFIG.components.button.hoverScale,
        hoverEffect: allowedHoverEffects.has(srcBtn.hoverEffect) ? srcBtn.hoverEffect : 'scale',
        transitionDuration: typeof srcBtn.transitionDuration === 'string' && /^\d+(?:ms|s)$/.test(srcBtn.transitionDuration.trim())
          ? srcBtn.transitionDuration.trim()
          : '150ms',
      },
      card: {
        borderRadius: pickUnit(srcCard.borderRadius, normalizedRadius.lg, true),
        padding: pickUnit(srcCard.padding, DEFAULT_CONFIG.components.card.padding, true),
        borderWidth: pickUnit(srcCard.borderWidth, DEFAULT_CONFIG.components.card.borderWidth, true),
        shadow: ['none', 'sm', 'md', 'lg', 'xl'].includes(srcCard.shadow) ? srcCard.shadow : 'sm',
        hoverEffect: allowedHoverEffects.has(srcCard.hoverEffect) ? srcCard.hoverEffect : 'none',
      },
      input: {
        borderRadius: pickUnit(srcInput.borderRadius, normalizedRadius.sm, true),
        paddingX: pickUnit(srcInput.paddingX, DEFAULT_CONFIG.components.input.paddingX, true),
        paddingY: pickUnit(srcInput.paddingY, DEFAULT_CONFIG.components.input.paddingY, true),
        borderWidth: pickUnit(srcInput.borderWidth, DEFAULT_CONFIG.components.input.borderWidth, true),
      },
      form: {
        gap: pickUnit(srcForm.gap, DEFAULT_CONFIG.components.form.gap, false),
        padding: pickUnit(srcForm.padding, DEFAULT_CONFIG.components.form.padding, false),
        borderRadius: pickUnit(srcForm.borderRadius, normalizedRadius.lg, true),
        labelWeight: pickWeight(srcForm.labelWeight, DEFAULT_CONFIG.components.form.labelWeight),
      },
    },
    customCss: '',
    configGroups: [],
    configGroup: {},
    configStyles: [],
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const rawPrompt = req.body?.prompt
  if (rawPrompt !== undefined && typeof rawPrompt !== 'string') {
    return res.status(400).json({ error: 'Prompt must be text.' })
  }
  const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : ''
  if (prompt.length > maxPromptLength) {
    return res.status(400).json({ error: `Prompt must be ${maxPromptLength} characters or fewer.` })
  }

  const style = typeof req.body?.style === 'string' && allowedStyles.has(req.body.style.toLowerCase())
    ? req.body.style.toLowerCase()
    : 'auto'

  const purpose = typeof req.body?.purpose === 'string' ? req.body.purpose.trim().slice(0, 120) : ''

  const requestedCount = Number(req.body?.variationsCount)
  const variationsCount = Number.isInteger(requestedCount) && requestedCount >= 1 && requestedCount <= 4
    ? requestedCount
    : 3

  const referenceImage = req.body?.referenceImage
  if (referenceImage !== undefined && referenceImage !== null) {
    if (
      typeof referenceImage !== 'object'
      || Array.isArray(referenceImage)
      || typeof referenceImage.data !== 'string'
      || !referenceImage.data
      || !['image/png', 'image/jpeg', 'image/webp'].includes(referenceImage.mime_type)
    ) {
      return res.status(400).json({ error: 'Reference image must be PNG, JPEG, or WebP.' })
    }
  }

  if (!prompt && !referenceImage?.data && !purpose) {
    return res.status(400).json({ error: 'Provide a theme prompt, website purpose, or reference image.' })
  }

  const access = checkAiFeatureAccess('themeGeneration', { userId: req.user?.id || null })
  if (!access.allowed) {
    return res.status(access.httpStatus).json(access.body)
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    console.error('GEMINI_API_KEY is missing.')
    return res.status(503).json({
      error: {
        code: 'AI_UNAVAILABLE',
        message: 'Gemini is not configured on the server.',
      },
    })
  }

  const activeModel = access.config.model || 'gemini-3.6-flash'
  let promptText = ''
  const hasImage = Boolean(referenceImage?.data)

  try {
    const ai = new GoogleGenAI({ apiKey })
    const input = []

    if (hasImage) {
      input.push({
        type: 'image',
        data: referenceImage.data,
        mime_type: referenceImage.mime_type,
      })
    }

    promptText = `You are an expert UI/UX design systems architect.
Generate ${variationsCount} complete, distinct, production-ready website theme variation${variationsCount > 1 ? 's' : ''}.

Inputs:
- User prompt: ${prompt || '(none provided — infer from website purpose and/or reference image)'}
- Requested style: ${style === 'auto' ? 'Choose the most suitable style(s) for the purpose and prompt' : style}
- Website purpose / industry: ${purpose || 'General website'}
- Reference image attached: ${hasImage ? 'Yes — analyze its exact color palette, typography feel, spacing, border radius, shadows, and visual aesthetic, and generate themes inspired by it (with varied interpretations).' : 'No'}

Requirements for EVERY variation:
1. Ensure strong WCAG-friendly contrast between background/surface and text/textMuted, and between primary/secondary/accent buttons and their labels.
2. Use real Google Fonts (e.g., Inter, Poppins, Plus Jakarta Sans, DM Sans, Space Grotesk, Outfit, Manrope, Playfair Display, Cormorant Garamond, Merriweather, Lora, Montserrat, Raleway, Roboto, Open Sans, Lato, Nunito, Source Sans 3, Roboto Mono). Pair heading and body fonts thoughtfully.
3. All color values MUST be 6-digit hex strings (#rrggbb).
4. All spacing, borderRadius, sizes, and layout dimensions MUST include valid CSS units (px, rem, em, or %).
5. Font weights MUST be one of: 100, 300, 400, 500, 600, 700, 800.
6. Make the ${variationsCount} variations meaningfully different from one another (e.g. different color temperatures, light vs. dark or tinted surfaces, sharp vs. rounded geometry, serif vs. sans pairings) while staying faithful to the prompt/style/purpose${hasImage ? ' and reference image' : ''}.

Return ONLY valid JSON (no markdown, no code fences, no explanation) matching this exact schema:
{
  ${hasImage ? `"referenceAnalysis": {
    "paletteSummary": "Brief description of detected colors",
    "typographyStyle": "Brief description of detected typography",
    "visualStyle": "Detected style (e.g. minimal, luxury, modern, corporate, colorful)",
    "mood": "2-4 words describing overall mood"
  },` : ''}
  "variations": [
    {
      "name": "Short evocative theme name (2-4 words)",
      "style": "corporate | minimal | luxury | modern | colorful",
      "description": "1-2 sentence explanation of this theme direction",
      "configJson": {
        "colors": {
          "primary": "#2563eb",
          "secondary": "#7c3aed",
          "accent": "#06b6d4",
          "background": "#ffffff",
          "surface": "#f8fafc",
          "text": "#0f172a",
          "textMuted": "#64748b",
          "border": "#e2e8f0"
        },
        "typography": {
          "fontFamily": "Inter",
          "fonts": {
            "primary": "Inter",
            "secondary": "Inter",
            "heading": "Plus Jakarta Sans",
            "body": "Inter",
            "button": "Inter",
            "link": "Inter"
          },
          "sizes": {
            "xs": "12px", "sm": "14px", "base": "16px", "lg": "18px", "xl": "20px", "2xl": "24px", "3xl": "30px",
            "h1": "40px", "h2": "32px", "h3": "24px", "h4": "20px", "h5": "18px", "h6": "16px",
            "paragraph": "16px", "primaryButton": "14px", "secondaryButton": "14px", "link": "14px"
          },
          "fontWeights": { "heading": 700, "body": 400, "button": 600 },
          "textStyles": {
            "h1": { "lineHeight": 1.15, "letterSpacing": "-0.5px", "fontStyle": "normal", "fontWeight": 700 },
            "h2": { "lineHeight": 1.2, "letterSpacing": "-0.25px", "fontStyle": "normal", "fontWeight": 700 },
            "h3": { "lineHeight": 1.3, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 600 },
            "h4": { "lineHeight": 1.35, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 600 },
            "h5": { "lineHeight": 1.4, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 600 },
            "h6": { "lineHeight": 1.4, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 600 },
            "paragraph": { "lineHeight": 1.6, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 400 },
            "primaryButton": { "lineHeight": 1.2, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 600 },
            "secondaryButton": { "lineHeight": 1.2, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 500 },
            "link": { "lineHeight": 1.4, "letterSpacing": "0px", "fontStyle": "normal", "fontWeight": 500 }
          },
          "lineHeight": 1.6,
          "letterSpacing": "0px"
        },
        "spacing": {
          "none": "0px", "base": "8px", "xs": "4px", "sm": "8px", "md": "16px", "lg": "24px", "xl": "32px", "2xl": "48px",
          "containerPadding": "24px", "section": "64px", "componentGap": "16px", "gridGap": "20px"
        },
        "borderRadius": {
          "none": "0px", "xs": "2px", "sm": "4px", "md": "8px", "lg": "16px", "xl": "24px", "full": "9999px"
        },
        "shadows": {
          "none": "none",
          "sm": "0 1px 2px 0 rgba(15, 23, 42, 0.05)",
          "md": "0 4px 6px -1px rgba(15, 23, 42, 0.1), 0 2px 4px -2px rgba(15, 23, 42, 0.06)",
          "lg": "0 10px 15px -3px rgba(15, 23, 42, 0.1), 0 4px 6px -4px rgba(15, 23, 42, 0.05)",
          "xl": "0 20px 25px -5px rgba(15, 23, 42, 0.12), 0 8px 10px -6px rgba(15, 23, 42, 0.05)"
        },
        "layout": {
          "contentWidth": "1140px",
          "sectionPaddingY": "56px",
          "sectionPaddingX": "24px",
          "elementGap": "16px"
        },
        "components": {
          "button": {
            "borderRadius": "8px", "paddingX": "18px", "paddingY": "10px", "borderWidth": "0px",
            "shadow": "sm", "hoverScale": "1.02", "hoverEffect": "scale", "transitionDuration": "150ms"
          },
          "card": {
            "borderRadius": "12px", "padding": "24px", "borderWidth": "1px", "shadow": "sm", "hoverEffect": "lift"
          },
          "input": {
            "borderRadius": "8px", "paddingX": "12px", "paddingY": "10px", "borderWidth": "1px"
          },
          "form": {
            "gap": "16px", "padding": "24px", "borderRadius": "12px", "labelWeight": 500
          }
        }
      }
    }
  ]
}`
    input.push({
      type: 'text',
      text: promptText,
    })

    const interaction = await ai.interactions.create({
      model: activeModel,
      input,
    })

    if (typeof interaction.output_text !== 'string' || !interaction.output_text.trim()) {
      throw new Error('Gemini returned an empty response.')
    }

    const parsed = parseJsonResponse(interaction.output_text)
    const rawVariations = Array.isArray(parsed?.variations) ? parsed.variations : []
    if (rawVariations.length === 0) {
      throw new Error('Gemini did not return any theme variations.')
    }

    const variations = rawVariations.slice(0, variationsCount).map((item, idx) => ({
      name: typeof item?.name === 'string' && item.name.trim()
        ? item.name.trim().slice(0, 80)
        : `AI Theme ${idx + 1}`,
      style: typeof item?.style === 'string' && item.style.trim()
        ? item.style.trim().toLowerCase()
        : (style === 'auto' ? 'modern' : style),
      description: typeof item?.description === 'string' ? item.description.trim().slice(0, 300) : '',
      configJson: normalizeGeneratedConfig(item?.configJson),
    }))

    const validation = validateThemeVariations(variations)
    const aiMeta = recordAiCallResult({
      feature: 'themeGeneration',
      userId: req.user?.id || null,
      config: access.config,
      interaction,
      promptText,
      imageCount: hasImage ? 1 : 0,
      outputText: interaction.output_text,
      status: 'success',
    })

    const referenceAnalysis = hasImage && parsed?.referenceAnalysis && typeof parsed.referenceAnalysis === 'object'
      ? {
          paletteSummary: String(parsed.referenceAnalysis.paletteSummary || ''),
          typographyStyle: String(parsed.referenceAnalysis.typographyStyle || ''),
          visualStyle: String(parsed.referenceAnalysis.visualStyle || ''),
          mood: String(parsed.referenceAnalysis.mood || ''),
        }
      : null

    return res.status(200).json({
      success: true,
      data: {
        referenceAnalysis,
        variations,
      },
      validation,
      aiMeta,
    })
  } catch (error) {
    console.error(
      'Gemini theme generation error:',
      error?.status || '',
      error?.message || 'Unknown error',
    )

    const status = Number(error?.status) || 502
    recordAiCallResult({
      feature: 'themeGeneration',
      userId: req.user?.id || null,
      config: access.config,
      promptText,
      imageCount: hasImage ? 1 : 0,
      status: 'error',
      errorCode: status === 429 ? 'AI_QUOTA_EXCEEDED' : 'AI_ERROR',
      errorMessage: error?.message || 'Gemini theme generation failed.',
    })
    return res.status(status).json({
      error: {
        code: status === 429 ? 'AI_QUOTA_EXCEEDED' : 'AI_UNAVAILABLE',
        message: status === 429
          ? 'Gemini quota reached. Please try again later or customize a preset theme.'
          : 'Gemini could not generate themes. Please revise your prompt or create a theme manually.',
      },
    })
  }
}

