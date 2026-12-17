import express from 'express'
import cors from 'cors'
import swaggerUi from 'swagger-ui-express'
import { prisma } from './database.js'
import { asyncHandler, handleApiError } from './api-utils.js'
import openapi from './openapi.js'
import pagesRouter from './routes/pages.js'
import projectsRouter from './routes/projects.js'
import componentsRouter from './routes/components.js'
import themesRouter from './routes/themes.js'
import authRouter from './routes/auth.js'
import mediaRouter, { getMediaAssetContent } from './routes/media.js'
import integrationsRouter from './routes/integrations.js'
import { requireAiEnabled, requireAuthentication } from './auth-middleware.js'
import generateHandler from '../../api/generate.js'
import generateFromPromptHandler from '../../api/generate-from-prompt.js'
import generateThemeHandler from '../../api/generate-theme.js'
import analyzePageHandler from '../../api/analyze-page.js'

const app = express()

const defaultOrigins = process.env.NODE_ENV === 'production'
  ? []
  : ['http://localhost:5173', 'http://127.0.0.1:5173']
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS === undefined
    ? defaultOrigins.join(',')
    : process.env.CORS_ORIGINS)
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),
)

app.use(cors({
  origin(origin, callback) {
    callback(null, !origin || allowedOrigins.has(origin.replace(/\/+$/, '')))
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
}))

app.use(express.json({ limit: '10mb' }))

app.get('/api/openapi.json', (req, res) => res.json(openapi))
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(null, {
  swaggerOptions: { url: '/api/openapi.json', validatorUrl: null },
  customSiteTitle: 'Component Builder API Documentation',
}))

app.get('/api/health', asyncHandler(async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`
    res.json({
      status: 'ok',
      message: 'Backend is connected',
      database: 'connected',
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    console.error('Database health check failed:', error)
    res.status(503).json({
      status: 'error',
      database: 'unavailable',
      timestamp: new Date().toISOString(),
    })
  }
}))

app.post('/api/generate', requireAuthentication, requireAiEnabled, asyncHandler(generateHandler))
app.post('/api/generate-from-prompt', requireAuthentication, requireAiEnabled, asyncHandler(generateFromPromptHandler))
app.post('/api/generate-theme', requireAuthentication, requireAiEnabled, asyncHandler(generateThemeHandler))
app.post('/api/analyze-page', requireAuthentication, requireAiEnabled, asyncHandler(analyzePageHandler))

app.use('/api/auth', authRouter)
app.use('/api/themes', requireAuthentication, themesRouter)
app.use('/api/projects', requireAuthentication, projectsRouter)
app.use('/api/pages', requireAuthentication, pagesRouter)
app.use('/api/components', requireAuthentication, componentsRouter)
app.get('/api/media/:id/content', getMediaAssetContent)
app.use('/api/media', requireAuthentication, mediaRouter)
app.use('/api/integrations', requireAuthentication, integrationsRouter)

app.use('/api', (req, res) => {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: 'API endpoint was not found.' },
  })
})

app.use(handleApiError)

export default app