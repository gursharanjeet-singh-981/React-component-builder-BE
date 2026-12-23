import { GoogleGenAI } from '@google/genai'
import {
  checkAiFeatureAccess,
  recordAiCallResult,
  sanitizeGeneratedLayout,
} from '../server/src/ai-guardrails.js'

const allowedElementTypes = new Set([
  'button',
  'text',
  'radio',
  'checkbox',
  'heading',
  'input',
  'image',
  'card',
  'badge',
  'alert',
  'toggle',
  'divider',
  'loader',
  'modal',
  'popover',
  'navbar',
  'hero',
  'formgroup',
  'footer',
])

const maxPromptLength = 4000
const maxRows = 24
const maxElements = 100
const maxLayoutLength = 100_000

const elementTypeAliases = new Map([
  ['paragraph', 'text'],
  ['description', 'text'],
  ['copy', 'text'],
  ['p', 'text'],
  ['title', 'heading'],
  ['h1', 'heading'],
  ['h2', 'heading'],
  ['h3', 'heading'],
  ['cta', 'button'],
  ['link', 'button'],
  ['anchor', 'button'],
  ['spacer', 'divider'],
  ['navigation', 'navbar'],
])

function parseLayout(responseText) {
  const jsonText = responseText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()

  return JSON.parse(jsonText)
}

function getElementText(element) {
  for (const field of ['label', 'text', 'title', 'content', 'description', 'name']) {
    if (typeof element[field] === 'string' && element[field].trim()) {
      return element[field].trim()
    }
  }
  return ''
}

function normalizeSupportedElement(element) {
  if ((element.type === 'navbar' || element.type === 'footer') && Array.isArray(element.links)) {
    const links = element.links
      .map((link) => typeof link === 'string'
        ? { label: link }
        : link && typeof link === 'object'
          ? link
          : null)
      .filter(Boolean)
      .filter((link) => typeof (link.label || link.name || link.title) === 'string')

    return {
      ...element,
      links: links.map((link) => link.label || link.name || link.title).join(', '),
      linkUrls: {
        ...(element.linkUrls && typeof element.linkUrls === 'object' ? element.linkUrls : {}),
        ...Object.fromEntries(
          links
            .filter((link) => typeof (link.url || link.href) === 'string')
            .map((link) => [link.label || link.name || link.title, link.url || link.href]),
        ),
      },
    }
  }

  return element
}

function normalizeElement(element) {
  if (!element || typeof element !== 'object' || Array.isArray(element)) {
    throw new Error('Gemini returned an invalid builder element.')
  }

  if (allowedElementTypes.has(element.type)) {
    return { elements: [normalizeSupportedElement(element)], rows: [], recoveredType: null }
  }

  if (element.type === 'container' || element.type === 'section' || element.type === 'group') {
    if (Array.isArray(element.rows)) {
      return { elements: [], rows: normalizeRows(element.rows), recoveredType: element.type }
    }

    const children = Array.isArray(element.elements)
      ? element.elements
      : Array.isArray(element.children)
        ? element.children
        : []
    const normalized = normalizeElements(children)
    return { ...normalized, recoveredType: element.type }
  }

  const alias = typeof element.type === 'string'
    ? elementTypeAliases.get(element.type.toLowerCase())
    : null
  const mappedType = alias || (element.src || element.url && element.alt ? 'image' : null)
  if (mappedType) {
    const mappedElement = { ...element, type: mappedType }
    const text = getElementText(element)
    if (mappedType === 'text' || mappedType === 'heading' || mappedType === 'button') {
      mappedElement.label ||= text
    }
    if (mappedType === 'button') {
      mappedElement.label ||= 'Learn more'
      mappedElement.link ||= element.href || element.url || ''
    }
    if (mappedType === 'image') {
      mappedElement.src ||= element.url || ''
      mappedElement.alt ||= text
    }
    return { elements: [mappedElement], rows: [], recoveredType: element.type }
  }

  const text = getElementText(element)
  if (text) {
    return {
      elements: [{ ...element, type: 'text', label: text }],
      rows: [],
      recoveredType: element.type,
    }
  }

  const children = Array.isArray(element.elements)
    ? element.elements
    : Array.isArray(element.children)
      ? element.children
      : []
  if (children.length) {
    return { ...normalizeElements(children), recoveredType: element.type }
  }

  return { elements: [], rows: [], recoveredType: element.type }
}

function normalizeElements(elements) {
  const normalized = { elements: [], rows: [], recoveredTypes: [] }
  for (const element of elements) {
    const result = normalizeElement(element)
    normalized.elements.push(...result.elements)
    normalized.rows.push(...result.rows)
    if (result.recoveredType) normalized.recoveredTypes.push(result.recoveredType)
    if (result.recoveredTypes) normalized.recoveredTypes.push(...result.recoveredTypes)
  }
  return normalized
}

function normalizeRows(rows) {
  const normalizedRows = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !Array.isArray(row.cols)) {
      normalizedRows.push(row)
      continue
    }

    const nestedRows = []
    const cols = row.cols.map((column) => {
      if (!column || typeof column !== 'object' || !Array.isArray(column.elements)) {
        return column
      }

      const normalized = normalizeElements(column.elements)
      nestedRows.push(...normalized.rows)
      return { ...column, elements: normalized.elements }
    })
    normalizedRows.push({ ...row, cols }, ...nestedRows)
  }
  return normalizedRows
}

function validateLayout(layout) {
  if (
    !layout
    || typeof layout !== 'object'
    || !Array.isArray(layout.rows)
    || layout.rows.length === 0
    || layout.rows.length > maxRows
  ) {
    throw new Error('Gemini returned an invalid page layout.')
  }

  if (JSON.stringify(layout).length > maxLayoutLength) {
    throw new Error('Gemini returned a page layout that is too large.')
  }

  let elementCount = 0
  for (const row of layout.rows) {
    if (
      !row
      || typeof row !== 'object'
      || !Array.isArray(row.cols)
      || row.cols.length < 1
      || row.cols.length > 4
    ) {
      throw new Error('Gemini returned an invalid row structure.')
    }

    for (const column of row.cols) {
      if (!column || typeof column !== 'object' || !Array.isArray(column.elements)) {
        throw new Error('Gemini returned an invalid column structure.')
      }

      for (const element of column.elements) {
        elementCount += 1
        if (
          !element
          || typeof element !== 'object'
          || !allowedElementTypes.has(element.type)
        ) {
          throw new Error('Gemini returned an unsupported builder element.')
        }
      }
    }
  }

  if (elementCount === 0 || elementCount > maxElements) {
    throw new Error('Gemini returned an invalid number of page elements.')
  }
}

export default async function generateFromPrompt(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' })
  }

  const promptValue = req.body?.prompt
  if (promptValue !== undefined && typeof promptValue !== 'string') {
    return res.status(400).json({ error: 'Page description must be text.' })
  }
  const prompt = typeof promptValue === 'string' ? promptValue.trim() : ''
  const { desktopImage, mobileImage } = req.body || {}
  const pageName = req.body?.pageName
  if (!prompt && !desktopImage?.data) {
    return res.status(400).json({ error: 'A page description or desktop design image is required.' })
  }
  if (prompt.length > maxPromptLength) {
    return res.status(400).json({
      error: `Page description must be ${maxPromptLength} characters or fewer.`,
    })
  }
  if (pageName !== undefined && (typeof pageName !== 'string' || pageName.length > 100)) {
    return res.status(400).json({ error: 'Page name must be text with 100 characters or fewer.' })
  }
  for (const [label, image] of [['Desktop', desktopImage], ['Mobile', mobileImage]]) {
    if (image === undefined || image === null) continue
    if (
      typeof image !== 'object'
      || Array.isArray(image)
      || typeof image.data !== 'string'
      || !image.data
      || !['image/png', 'image/jpeg', 'image/webp'].includes(image.mime_type)
    ) {
      return res.status(400).json({ error: `${label} design image must be PNG, JPEG, or WebP.` })
    }
  }
  if (mobileImage?.data && !desktopImage?.data) {
    return res.status(400).json({ error: 'A desktop design image is required when a mobile design image is provided.' })
  }
  const imageBased = Boolean(desktopImage?.data)
  const featureKey = imageBased ? 'designToCode' : 'pageGeneration'
  const access = checkAiFeatureAccess(featureKey, { userId: req.user?.id || null })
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
  let imageCount = 0

  try {
    const ai = new GoogleGenAI({ apiKey })
    const generationPrompt = prompt || 'Recreate the uploaded design as an editable page.'
    const input = []
    for (const image of [desktopImage, mobileImage]) {
      if (image?.data && image?.mime_type) {
        input.push({
          type: 'image',
          data: image.data,
          mime_type: image.mime_type,
        })
        imageCount += 1
      }
    }
    promptText = `${imageBased
  ? `Create a polished, responsive, editable Component Builder page from the uploaded design image${mobileImage?.data ? 's' : ''}. Match the visual structure, content, colors, spacing, and typography as closely as possible.`
  : 'Create a polished, responsive landing page from the user brief below.'}

Page name: ${typeof pageName === 'string' && pageName.trim()
  ? pageName.trim()
  : 'AI Generated Page'}

User brief:
${generationPrompt}

Return ONLY valid JSON with this shape:
{"name":"Short page name","rows":[{"gap":{"desktop":4,"tablet":3,"mobile":2},"stackOnMobile":true,"verticalPadding":{"desktop":2,"tablet":2,"mobile":2},"horizontalPadding":{"desktop":4,"tablet":3,"mobile":2},"cols":[{"flex":1,"elements":[{"type":"hero","title":"...","subtitle":"...","ctaLabel":"...","bg":"#...","align":"center"}]}]}]}

This JSON is imported directly into the app's visual Component Builder. Use only these editable element types: navbar, hero, heading, text, button, image, card, badge, divider, formgroup, footer, alert, checkbox, radio, input, toggle, loader, modal, popover. Do not invent types such as section, container, paragraph, or link; represent sections as rows, paragraphs as text elements, and links as navbar/footer link labels.
Every row must have a cols array with 1 to 4 columns. Every column must have an elements array. Use builder fields such as navbar (brand, links as a comma-separated string, bg, color), hero (title, subtitle, ctaLabel, ctaBg, ctaColor, bg, align, titleColor, subtitleColor, minHeight, verticalPadding, horizontalPadding), heading (label, color, fontSize, fontWeight, align), text (label, color, fontSize, fontWeight, align), button (label, bg, color, fontSize, rounded, padding), image (src, alt, rounded, objectFit), card (title, subtitle, image, bg, ctaLabel, ctaBg, ctaColor), badge (label, bg, color), footer (brand, description, links as a comma-separated string, bg, color, copyright). For responsive typography, use objects with desktop, tablet, and mobile numeric values. Use standard CSS color values and safe HTTPS image URLs or leave images empty.
${imageBased
  ? 'Recreate the visible page sections from the design.'
  : 'Create a complete page with navigation/header, hero, useful sections relevant to the brief, and a footer when appropriate. Use brief-specific copy rather than placeholders.'}
Keep the sections concise and visually coherent. Do not output JSX, HTML, CSS, markdown, code fences, or explanation.`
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

    const rawLayout = parseLayout(interaction.output_text)
    if (JSON.stringify(rawLayout).length > maxLayoutLength) {
      throw new Error('Gemini returned a page layout that is too large.')
    }

    const layout = {
      ...rawLayout,
      rows: normalizeRows(rawLayout.rows),
    }
    validateLayout(layout)
    const { layout: safeLayout, validation } = sanitizeGeneratedLayout(layout)

    const originalTypes = []
    for (const row of rawLayout.rows || []) {
      for (const column of row?.cols || []) {
        for (const element of column?.elements || []) {
          if (element?.type && !allowedElementTypes.has(element.type)) {
            originalTypes.push(element.type)
          }
        }
      }
    }
    if (originalTypes.length) {
      console.warn('Recovered unsupported Gemini builder element types:', [...new Set(originalTypes)])
      validation.warnings.push(`Normalized unsupported element type(s): ${[...new Set(originalTypes)].join(', ')}.`)
    }

    const name = typeof safeLayout.name === 'string' && safeLayout.name.trim()
      ? safeLayout.name.trim().slice(0, 100)
      : 'AI Generated Page'

    const aiMeta = recordAiCallResult({
      feature: featureKey,
      userId: req.user?.id || null,
      config: access.config,
      interaction,
      promptText,
      imageCount,
      outputText: interaction.output_text,
      status: 'success',
    })

    return res.status(200).json({
      success: true,
      data: { name, rows: safeLayout.rows },
      validation,
      aiMeta,
    })
  } catch (error) {
    console.error(
      'Gemini prompt generation error:',
      error?.status || '',
      error?.message || 'Unknown error',
    )

    const status = Number(error?.status) || 502
    recordAiCallResult({
      feature: featureKey,
      userId: req.user?.id || null,
      config: access.config,
      promptText,
      imageCount,
      status: 'error',
      errorCode: status === 429 ? 'AI_QUOTA_EXCEEDED' : 'AI_ERROR',
      errorMessage: error?.message || 'Gemini prompt generation failed.',
    })
    return res.status(status).json({
      error: {
        code: status === 429 ? 'AI_QUOTA_EXCEEDED' : 'AI_UNAVAILABLE',
        message: status === 429
          ? 'Gemini quota reached. Please try again later or switch to a template.'
          : 'Gemini could not create a valid page. Please revise the prompt or start from a template.',
      },
    })
  }
}
