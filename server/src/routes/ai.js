import express from 'express'
import { requireAuthentication } from '../auth-middleware.js'
import {
  getAiStatusSnapshot,
  getAiUsage,
  resetAiUsage,
  updateAiConfig,
} from '../ai-config.js'

const router = express.Router()

// Public status endpoint so the UI can clearly indicate enabled/disabled/unavailable/limit-reached
router.get('/status', (req, res) => {
  res.json({
    success: true,
    data: getAiStatusSnapshot(),
  })
})

router.get('/config', requireAuthentication, (req, res) => {
  res.json({
    success: true,
    data: getAiStatusSnapshot(),
  })
})

router.put('/config', requireAuthentication, (req, res) => {
  try {
    const updated = updateAiConfig(req.body || {})
    res.json({
      success: true,
      data: updated,
    })
  } catch (error) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: error?.message || 'Invalid AI configuration payload.',
      },
    })
  }
})

router.get('/usage', requireAuthentication, (req, res) => {
  const usage = getAiUsage()
  const snapshot = getAiStatusSnapshot()
  res.json({
    success: true,
    data: {
      ...snapshot.usage,
      byFeature: usage.byFeature,
      recentEvents: usage.recentEvents,
      limits: snapshot.limits,
      pricing: snapshot.pricing,
      model: snapshot.model,
    },
  })
})

router.post('/usage/reset', requireAuthentication, (req, res) => {
  const snapshot = resetAiUsage()
  res.json({
    success: true,
    data: snapshot,
  })
})

export default router
