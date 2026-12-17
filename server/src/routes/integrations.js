import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { Router } from 'express'
import { ApiError, asyncHandler, requireText } from '../api-utils.js'
import { prisma } from '../database.js'
import {
  createGeneratedMultiPageProjectFiles,
  createGeneratedProjectFiles,
} from '../generated-project.js'
import { requireAuthentication } from '../auth-middleware.js'

const router = Router()
const providers = new Set(['vercel'])
const vercelApi = 'https://api.vercel.com'
const activeDeploymentStates = new Set([
  'QUEUED',
  'INITIALIZING',
  'BUILDING',
  'ANALYZING',
  'UPLOADING',
  'DEPLOYING',
  'FINALIZING',
])

function getEncryptionKey() {
  const encodedKey = process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY
  if (!encodedKey) {
    throw new ApiError(503, 'INTEGRATION_NOT_CONFIGURED', 'INTEGRATION_TOKEN_ENCRYPTION_KEY is not configured.')
  }

  const key = Buffer.from(encodedKey, 'base64')
  if (key.length !== 32 || key.toString('base64') !== encodedKey) {
    throw new ApiError(503, 'INTEGRATION_NOT_CONFIGURED', 'INTEGRATION_TOKEN_ENCRYPTION_KEY must be a Base64-encoded 32-byte key.')
  }
  return key
}

function encryptTokens(tokens) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', getEncryptionKey(), iv)
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(tokens), 'utf8'),
    cipher.final(),
  ])
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.')
}

function decryptTokens(value) {
  const [version, encodedIv, encodedTag, encodedData] = value.split('.')
  if (version !== 'v1' || !encodedIv || !encodedTag || !encodedData) {
    throw new ApiError(500, 'INTEGRATION_CREDENTIAL_ERROR', 'The saved provider connection cannot be read.')
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(encodedIv, 'base64url'))
    decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'))
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(encodedData, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
    return JSON.parse(plaintext)
  } catch {
    throw new ApiError(500, 'INTEGRATION_CREDENTIAL_ERROR', 'The saved provider connection cannot be decrypted. Check INTEGRATION_TOKEN_ENCRYPTION_KEY.')
  }
}

async function requestProviderJson(url, token, provider, options = {}) {
  let response
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...options.headers,
      },
    })
  } catch {
    throw new ApiError(502, 'INTEGRATION_ERROR', `${provider} could not be reached.`)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new ApiError(502, 'INTEGRATION_ERROR', `${provider} returned an invalid response.`)
  }
  if (!response.ok) {
    const message = result.error?.message || result.message
    const error = new ApiError(
      response.status === 401 || response.status === 403 ? 400 : 502,
      'INTEGRATION_ERROR',
      message || `${provider} rejected the request with status ${response.status}.`,
    )
    error.providerStatus = response.status
    throw error
  }
  return result
}

function extractBuildErrorDetails(events) {
  if (!Array.isArray(events)) return ''

  const lines = events
    .flatMap((event) => {
      const text = event?.payload?.text || event?.text
      return typeof text === 'string' ? text.split(/\r?\n/) : []
    })
    .map((line) => line
      .replace(/\u001b\[[0-9;]*m/g, '')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
      .replace(/\b((?:api[_-]?key|access[_-]?token|password|secret)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
      .trim())
    .filter(Boolean)

  const diagnosticPattern = /error during build|transform failed|expected .+ but found|failed to compile|module not found|could not resolve|cannot find module|syntaxerror|typeerror|referenceerror|error TS\d+|(?:^|\s)error:/i
  let diagnosticIndex = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (diagnosticPattern.test(lines[index])) diagnosticIndex = index
  }
  if (diagnosticIndex < 0) return ''

  return lines
    .slice(Math.max(0, diagnosticIndex - 3), Math.min(lines.length, diagnosticIndex + 9))
    .join('\n')
    .slice(0, 3500)
}

async function getVercelBuildErrorDetails(deploymentId, token) {
  try {
    const events = await requestProviderJson(
      `${vercelApi}/v3/deployments/${encodeURIComponent(deploymentId)}/events?direction=forward&limit=1000`,
      token,
      'Vercel',
    )
    return extractBuildErrorDetails(events)
  } catch (error) {
    console.warn('Could not fetch Vercel deployment build logs:', error?.message || 'Unknown error')
    return ''
  }
}

function formatVercelDeploymentLogs(events) {
  if (!Array.isArray(events)) {
    throw new ApiError(502, 'INTEGRATION_ERROR', 'Vercel returned an invalid build log response.')
  }

  return events.map((event) => {
    const text = event?.payload?.text || event?.text
    if (typeof text === 'string') {
      return text
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
        .replace(/\b((?:api[_-]?key|access[_-]?token|password|secret)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    }

    return `[${typeof event?.type === 'string' ? event.type : 'event'}] ${JSON.stringify(event?.payload || event)}`
  }).join('\n')
}

async function refreshVercelDeployment(savedDeployment, token) {
  const savedState = String(savedDeployment.deploymentState || '').toUpperCase()
  const isSavedFailure = savedState === 'ERROR' || savedState === 'CANCELED' || savedState === 'CANCELLED'
  const shouldRefreshLogs = isSavedFailure && savedDeployment.deploymentLogsChecked !== true
  const shouldRefreshStatus = activeDeploymentStates.has(savedState)
  if (
    (!shouldRefreshStatus && !shouldRefreshLogs)
    || typeof savedDeployment.deploymentId !== 'string'
  ) {
    return savedDeployment
  }

  const deployment = shouldRefreshStatus
    ? await requestProviderJson(
      `${vercelApi}/v13/deployments/${encodeURIComponent(savedDeployment.deploymentId)}`,
      token,
      'Vercel',
    )
    : savedDeployment
  const deploymentState = String(deployment.readyState || deployment.status || savedState).toUpperCase()
  const isFailure = deploymentState === 'ERROR' || deploymentState === 'CANCELED' || deploymentState === 'CANCELLED'
  const providerError = deployment.errorMessage || deployment.error?.message || savedDeployment.deploymentError
  const providerErrorCode = deployment.errorCode || deployment.error?.code || savedDeployment.deploymentErrorCode
  const fallbackError = typeof providerError === 'string' && providerError.trim()
    ? providerError.trim().slice(0, 2000)
    : `Vercel marked the deployment as ${deploymentState}. Check the deployment logs for details.`
  const buildErrorDetails = isFailure
    ? await getVercelBuildErrorDetails(savedDeployment.deploymentId, token)
    : ''
  const deploymentError = buildErrorDetails
    ? `${fallbackError}\n\nBuild log details:\n${buildErrorDetails}`.slice(0, 5000)
    : fallbackError

  return {
    ...savedDeployment,
    deploymentState,
    deploymentUrl: deployment.url ? `https://${deployment.url}` : savedDeployment.deploymentUrl || null,
    deploymentError: isFailure ? deploymentError : null,
    deploymentErrorCode: isFailure && providerErrorCode ? String(providerErrorCode).slice(0, 100) : null,
    deploymentLogsChecked: isFailure,
    deploymentUpdatedAt: new Date().toISOString(),
  }
}

function deploymentStatusChanged(previous, next) {
  return next.deploymentState !== previous.deploymentState
    || next.deploymentUrl !== (previous.deploymentUrl || null)
    || next.deploymentError !== (previous.deploymentError || null)
    || next.deploymentErrorCode !== (previous.deploymentErrorCode || null)
    || next.deploymentLogsChecked !== (previous.deploymentLogsChecked || false)
}

async function saveConnection({ userId, provider, providerAccountId, accountName, tokens }) {
  await prisma.integrationConnection.upsert({
    where: { userId_provider: { userId, provider } },
    create: {
      userId,
      provider,
      providerAccountId: String(providerAccountId),
      accountName,
      encryptedAccessToken: encryptTokens(tokens),
    },
    update: {
      providerAccountId: String(providerAccountId),
      accountName,
      encryptedAccessToken: encryptTokens(tokens),
    },
  })
}

async function requireConnection(userId, provider) {
  const connection = await prisma.integrationConnection.findUnique({
    where: { userId_provider: { userId, provider } },
  })
  if (!connection) {
    throw new ApiError(400, 'INTEGRATION_NOT_CONNECTED', `Connect ${provider} before continuing.`)
  }

  const tokens = decryptTokens(connection.encryptedAccessToken)
  return { connection, token: tokens.accessToken }
}

async function saveDeploymentFailure(projectId, vercelProjectId, error) {
  const deploymentError = typeof error?.message === 'string' && error.message.trim()
    ? error.message.trim().slice(0, 2000)
    : 'Vercel could not start the deployment.'
  const failure = {
    projectId: vercelProjectId || null,
    projectUrl: 'https://vercel.com/dashboard',
    deploymentId: null,
    deploymentUrl: null,
    deploymentState: 'ERROR',
    deploymentError,
    deploymentErrorCode: typeof error?.code === 'string' ? error.code : null,
    deploymentUpdatedAt: new Date().toISOString(),
  }
  await prisma.project.update({
    where: { id: projectId },
    data: { deploymentJson: failure },
  })
  return failure
}

function requireHttpsUrl(value, field, nullable = false) {
  if (nullable && value === null) return null
  const url = requireText(value, field)
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new ApiError(400, 'VALIDATION_ERROR', `${field} must be a valid HTTPS URL.`)
  }
  if (parsed.protocol !== 'https:') {
    throw new ApiError(400, 'VALIDATION_ERROR', `${field} must be a valid HTTPS URL.`)
  }
  return url
}

function validatePublishingResult(value) {
  const deployment = value.deployment
  if (!deployment || typeof deployment !== 'object') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'deployment must be a Vercel deployment result.')
  }

  return {
    deployment: {
      projectId: requireText(deployment.projectId, 'deployment.projectId'),
      projectUrl: requireHttpsUrl(deployment.projectUrl, 'deployment.projectUrl'),
      deploymentId: requireText(deployment.deploymentId, 'deployment.deploymentId'),
      deploymentUrl: requireHttpsUrl(deployment.deploymentUrl, 'deployment.deploymentUrl', true),
      deploymentState: requireText(deployment.deploymentState, 'deployment.deploymentState'),
      ...(typeof deployment.deploymentError === 'string'
        ? { deploymentError: deployment.deploymentError.slice(0, 5000) }
        : {}),
      ...(typeof deployment.deploymentErrorCode === 'string'
        ? { deploymentErrorCode: deployment.deploymentErrorCode.slice(0, 100) }
        : {}),
      ...(typeof deployment.deploymentLogsChecked === 'boolean'
        ? { deploymentLogsChecked: deployment.deploymentLogsChecked }
        : {}),
      ...(typeof deployment.deploymentUpdatedAt === 'string'
        ? { deploymentUpdatedAt: deployment.deploymentUpdatedAt }
        : {}),
    },
  }
}

router.get('/publishing-results/:documentId', requireAuthentication, asyncHandler(async (req, res) => {
  const documentId = requireText(req.params.documentId, 'documentId')
  if (documentId.length > 200) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'documentId must be 200 characters or fewer.')
  }
  const result = await prisma.builderPublishingResult.findUnique({
    where: { userId_documentId: { userId: req.user.id, documentId } },
    select: { resultJson: true },
  })
  let resultJson = result?.resultJson || null
  if (req.query.refresh === 'true' && resultJson?.deployment) {
    const savedDeployment = resultJson.deployment
    const savedState = String(savedDeployment.deploymentState || '').toUpperCase()
    const hasPendingState = activeDeploymentStates.has(savedState)
    const isFailure = savedState === 'ERROR' || savedState === 'CANCELED' || savedState === 'CANCELLED'
    if (
      (hasPendingState || (isFailure && savedDeployment.deploymentLogsChecked !== true))
      && typeof savedDeployment.deploymentId === 'string'
    ) {
      const { token } = await requireConnection(req.user.id, 'vercel')
      const deployment = await refreshVercelDeployment(savedDeployment, token)
      resultJson = { ...resultJson, deployment }
      if (deploymentStatusChanged(savedDeployment, deployment)) {
        await prisma.builderPublishingResult.update({
          where: { userId_documentId: { userId: req.user.id, documentId } },
          data: { resultJson },
        })
      }
    }
  }
  res.json({ data: resultJson })
}))

router.put('/publishing-results/:documentId', requireAuthentication, asyncHandler(async (req, res) => {
  const documentId = requireText(req.params.documentId, 'documentId')
  if (documentId.length > 200) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'documentId must be 200 characters or fewer.')
  }
  const resultJson = validatePublishingResult(req.body)
  const result = await prisma.builderPublishingResult.upsert({
    where: { userId_documentId: { userId: req.user.id, documentId } },
    create: { userId: req.user.id, documentId, resultJson },
    update: { resultJson },
    select: { resultJson: true },
  })
  res.json({ data: result.resultJson })
}))

router.get('/connections', requireAuthentication, asyncHandler(async (req, res) => {
  const connections = await prisma.integrationConnection.findMany({
    where: { userId: req.user.id, provider: { in: [...providers] } },
    select: { provider: true, accountName: true, createdAt: true },
  })
  res.json({
    data: Object.fromEntries([...providers].map((provider) => [
      provider,
      connections.find((connection) => connection.provider === provider) || null,
    ])),
  })
}))

router.put('/credentials/:provider', requireAuthentication, asyncHandler(async (req, res) => {
  const { provider } = req.params
  if (!providers.has(provider)) {
    throw new ApiError(404, 'NOT_FOUND', 'Integration provider was not found.')
  }

  const accessToken = requireText(req.body?.token, 'token')
  if (accessToken.length > 10_000) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'token is too long.')
  }
  const account = await requestProviderJson(`${vercelApi}/v2/user`, accessToken, 'Vercel')
  const accountId = account.user?.id || account.id
  const accountName = account.user?.username || account.user?.name || account.user?.email || 'Vercel account'
  if (!accountId || !accountName) {
    throw new ApiError(502, 'INTEGRATION_ERROR', `${provider} did not return account details for this token.`)
  }

  getEncryptionKey()
  await saveConnection({
    userId: req.user.id,
    provider,
    providerAccountId: accountId,
    accountName,
    tokens: { accessToken, expiresAt: null },
  })

  res.json({ data: { provider, accountName } })
}))

router.delete('/:provider', requireAuthentication, asyncHandler(async (req, res) => {
  if (!providers.has(req.params.provider)) {
    throw new ApiError(404, 'NOT_FOUND', 'Integration provider was not found.')
  }
  await prisma.integrationConnection.deleteMany({
    where: { userId: req.user.id, provider: req.params.provider },
  })
  res.status(204).end()
}))

router.get('/vercel/projects/:projectId/deployment-status', requireAuthentication, asyncHandler(async (req, res) => {
  const project = await prisma.project.findFirst({
    where: { id: req.params.projectId, userId: req.user.id },
    select: { id: true, deploymentJson: true },
  })
  if (!project) {
    throw new ApiError(404, 'NOT_FOUND', 'Project was not found.')
  }

  const savedDeployment = project.deploymentJson
  if (!savedDeployment || typeof savedDeployment.deploymentId !== 'string') {
    throw new ApiError(409, 'CONFLICT', 'This project has no active Vercel deployment to check.')
  }

  const { token } = await requireConnection(req.user.id, 'vercel')
  const updatedDeployment = await refreshVercelDeployment(savedDeployment, token)
  if (deploymentStatusChanged(savedDeployment, updatedDeployment)) {
    await prisma.project.update({
      where: { id: project.id },
      data: { deploymentJson: updatedDeployment },
    })
  }

  res.json({ data: updatedDeployment })
}))

router.get('/vercel/deployments/:deploymentId/logs', requireAuthentication, asyncHandler(async (req, res) => {
  const deploymentId = requireText(req.params.deploymentId, 'deploymentId')
  const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : ''
  const documentId = typeof req.query.documentId === 'string' ? req.query.documentId : ''
  if (Boolean(projectId) === Boolean(documentId)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Provide exactly one of projectId or documentId.')
  }

  let savedDeployment
  if (projectId) {
    const project = await prisma.project.findFirst({
      where: { id: projectId, userId: req.user.id },
      select: { deploymentJson: true },
    })
    savedDeployment = project?.deploymentJson
  } else {
    if (documentId.length > 200) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'documentId must be 200 characters or fewer.')
    }
    const publishingResult = await prisma.builderPublishingResult.findUnique({
      where: { userId_documentId: { userId: req.user.id, documentId } },
      select: { resultJson: true },
    })
    savedDeployment = publishingResult?.resultJson?.deployment
  }

  if (!savedDeployment || savedDeployment.deploymentId !== deploymentId) {
    throw new ApiError(404, 'NOT_FOUND', 'Deployment was not found for this document or project.')
  }

  const { token } = await requireConnection(req.user.id, 'vercel')
  const events = await requestProviderJson(
    `${vercelApi}/v3/deployments/${encodeURIComponent(deploymentId)}/events?direction=forward&limit=-1`,
    token,
    'Vercel',
  )

  res.json({
    data: {
      deploymentId,
      logs: formatVercelDeploymentLogs(events),
    },
  })
}))

router.post('/vercel/deploy', requireAuthentication, asyncHandler(async (req, res) => {
  const name = requireText(req.body?.name, 'name')
  const pageName = requireText(req.body?.pageName, 'pageName')
  const jsx = requireText(req.body?.jsx, 'jsx')
  const themeCss = typeof req.body?.themeCss === 'string' ? req.body.themeCss.slice(0, 200_000) : ''
  if (!/^[a-z0-9._-]{1,100}$/.test(name)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Project name may contain lowercase letters, numbers, dots, underscores, and hyphens.')
  }
  if (jsx.length > 1_000_000) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Generated JSX exceeds the 1 MB deployment limit.')
  }

  const { token } = await requireConnection(req.user.id, 'vercel')
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  let project
  try {
    project = await requestProviderJson(`${vercelApi}/v11/projects`, token, 'Vercel', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name,
        framework: 'vite',
        installCommand: 'npm install',
        buildCommand: 'npm run build',
        outputDirectory: 'dist',
      }),
    })
  } catch (error) {
    if (error.providerStatus !== 409) throw error
    try {
      project = await requestProviderJson(
        `${vercelApi}/v9/projects/${encodeURIComponent(name)}`,
        token,
        'Vercel',
      )
    } catch (lookupError) {
      if (lookupError.providerStatus === 404) throw error
      throw lookupError
    }
  }

  const projectSettings = {
    framework: 'vite',
    installCommand: 'npm install',
    buildCommand: 'npm run build',
    outputDirectory: 'dist',
  }
  const files = createGeneratedProjectFiles(pageName, jsx, themeCss).map(({ path, content }) => ({
    file: path,
    data: content,
    encoding: 'utf-8',
  }))
  const deployment = await requestProviderJson(`${vercelApi}/v13/deployments`, token, 'Vercel', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: project.name,
      project: project.id,
      target: 'production',
      files,
      projectSettings,
    }),
  })

  res.status(202).json({
    data: {
      projectId: project.id,
      projectUrl: 'https://vercel.com/dashboard',
      deploymentId: deployment.id,
      deploymentUrl: deployment.url ? `https://${deployment.url}` : null,
      deploymentState: deployment.readyState || deployment.status || 'QUEUED',
    },
  })
}))

router.post('/vercel/deploy-project', requireAuthentication, asyncHandler(async (req, res) => {
  const projectId = requireText(req.body?.projectId, 'projectId')
  const requestedPages = req.body?.pages
  if (!Array.isArray(requestedPages) || requestedPages.length < 1 || requestedPages.length > 50) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'pages must contain between 1 and 50 project pages.')
  }

  const project = await prisma.project.findFirst({
    where: { id: projectId, userId: req.user.id },
    include: {
      pages: {
        where: { userId: req.user.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, slug: true },
      },
    },
  })
  if (!project) {
    throw new ApiError(404, 'NOT_FOUND', 'Project was not found.')
  }
  if (project.pages.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Add at least one page to the project before deploying.')
  }
  if (requestedPages.length !== project.pages.length) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Deploy the complete set of pages currently in the project.')
  }

  const requestedById = new Map()
  let totalJsxLength = 0
  for (const requestedPage of requestedPages) {
    const pageId = requireText(requestedPage?.pageId, 'pages[].pageId')
    if (requestedById.has(pageId)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'A project page was included more than once.')
    }
    const jsx = requireText(requestedPage?.jsx, 'pages[].jsx')
    if (jsx.length > 1_000_000) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'A generated page exceeds the 1 MB deployment limit.')
    }
    totalJsxLength += jsx.length
    requestedById.set(pageId, jsx)
  }
  if (totalJsxLength > 4_000_000) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'The generated project exceeds the 4 MB deployment limit.')
  }

  const pages = project.pages.map((page) => {
    const jsx = requestedById.get(page.id)
    if (!jsx) {
      throw new ApiError(400, 'VALIDATION_ERROR', `Page "${page.name}" is missing from the deployment.`)
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(page.slug)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `Page "${page.name}" must have a URL slug containing lowercase letters, numbers, and hyphens.`)
    }
    return { ...page, jsx }
  })
  if (new Set(pages.map((page) => page.slug)).size !== pages.length) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Each page in a project must have a unique URL slug.')
  }

  const { token } = await requireConnection(req.user.id, 'vercel')
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const vercelProjectName = `${project.slug}-${project.id}`
  let vercelProject = project.vercelProjectId
    ? { id: project.vercelProjectId, name: vercelProjectName }
    : null
  if (!project.vercelProjectId) {
    try {
      vercelProject = await requestProviderJson(`${vercelApi}/v11/projects`, token, 'Vercel', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: vercelProjectName,
          framework: 'vite',
          installCommand: 'npm install',
          buildCommand: 'npm run build',
          outputDirectory: 'dist',
        }),
      })
    } catch (error) {
      if (error.providerStatus === 409) {
        error = new ApiError(409, 'CONFLICT', 'The Vercel project name is already in use. Change the project slug and try again.')
      }
      await saveDeploymentFailure(project.id, project.vercelProjectId, error)
      throw error
    }
    await prisma.project.update({
      where: { id: project.id },
      data: { vercelProjectId: vercelProject.id },
    })
  }

  const projectSettings = {
    framework: 'vite',
    installCommand: 'npm install',
    buildCommand: 'npm run build',
    outputDirectory: 'dist',
  }
  const themeCss = typeof req.body?.themeCss === 'string' ? req.body.themeCss.slice(0, 200_000) : ''
  const files = createGeneratedMultiPageProjectFiles(project.slug, pages, themeCss).map(({ path, content }) => ({
    file: path,
    data: content,
    encoding: 'utf-8',
  }))
  let deployment
  try {
    deployment = await requestProviderJson(`${vercelApi}/v13/deployments`, token, 'Vercel', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: vercelProject.name || vercelProjectName,
        project: vercelProject.id,
        target: 'production',
        files,
        projectSettings,
      }),
    })
    if (typeof deployment.id !== 'string' || !deployment.id) {
      throw new ApiError(502, 'INTEGRATION_ERROR', 'Vercel did not return a deployment ID.')
    }
  } catch (error) {
    await saveDeploymentFailure(project.id, vercelProject.id, error)
    throw error
  }

  const result = {
    projectId: vercelProject.id,
    projectUrl: 'https://vercel.com/dashboard',
    deploymentId: deployment.id,
    deploymentUrl: deployment.url ? `https://${deployment.url}` : null,
    deploymentState: deployment.readyState || deployment.status || 'QUEUED',
    deploymentError: null,
    deploymentErrorCode: null,
    deploymentUpdatedAt: new Date().toISOString(),
  }
  await prisma.project.update({
    where: { id: project.id },
    data: { vercelProjectId: vercelProject.id, deploymentJson: result },
  })

  res.status(202).json({ data: result })
}))

export default router
