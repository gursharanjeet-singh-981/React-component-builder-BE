import { Router } from 'express'
import { prisma } from '../database.js'
import {
  ApiError,
  asyncHandler,
  requireJson,
  requireText,
} from '../api-utils.js'

const router = Router()
const pageStatuses = new Set(['DRAFT', 'PUBLISHED'])
const pageVersionSources = new Set(['PROMPT', 'AI_ASSISTANT', 'BUILDER'])

async function requireOwnedPage(id, userId) {
  const page = await prisma.page.findFirst({ where: { id, userId } })
  if (!page) {
    throw new ApiError(404, 'NOT_FOUND', 'Page was not found.')
  }
  return page
}

async function requireOwnedTheme(id, userId) {
  const theme = await prisma.theme.findFirst({ where: { id, userId } })
  if (!theme) {
    throw new ApiError(404, 'NOT_FOUND', 'Theme was not found.')
  }
  return theme
}

async function requireOwnedProject(id, userId) {
  const project = await prisma.project.findFirst({ where: { id, userId } })
  if (!project) {
    throw new ApiError(404, 'NOT_FOUND', 'Project was not found.')
  }
  return project
}

function requireStatus(value) {
  if (!pageStatuses.has(value)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'status must be DRAFT or PUBLISHED.')
  }
  return value
}

function requireVersionSource(value) {
  if (value === undefined) return 'BUILDER'
  if (!pageVersionSources.has(value)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'versionSource must be PROMPT, AI_ASSISTANT, or BUILDER.')
  }
  return value
}

function requireSourcePrompt(value) {
  if (value === undefined || value === null) return null
  const prompt = requireText(value, 'sourcePrompt')
  if (prompt.length > 4000) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'sourcePrompt must be no more than 4000 characters.')
  }
  return prompt
}

function requireVersionNumber(value) {
  const version = Number(value)
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'version must be a positive integer.')
  }
  return version
}

router.get('/', asyncHandler(async (req, res) => {
  const where = { userId: req.user.id }
  if (req.query.themeId !== undefined) {
    where.themeId = requireText(req.query.themeId, 'themeId')
  }
  if (req.query.status !== undefined) {
    where.status = requireStatus(req.query.status)
  }

  const pages = await prisma.page.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      theme: { select: { id: true, name: true, slug: true } },
      project: { select: { id: true, name: true, slug: true } },
    },
  })
  res.json({ data: pages })
}))

router.post('/', asyncHandler(async (req, res) => {
  const themeId = requireText(req.body?.themeId, 'themeId')
  await requireOwnedTheme(themeId, req.user.id)
  const projectId = req.body?.projectId === undefined || req.body.projectId === null
    ? null
    : requireText(req.body.projectId, 'projectId')
  if (projectId) await requireOwnedProject(projectId, req.user.id)
  const name = requireText(req.body?.name, 'name')
  const slug = requireText(req.body?.slug, 'slug')
  const contentJson = requireJson(req.body?.contentJson, 'contentJson')
  const versionSource = requireVersionSource(req.body?.versionSource)
  const sourcePrompt = requireSourcePrompt(req.body?.sourcePrompt)
  if (sourcePrompt && versionSource === 'BUILDER') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'sourcePrompt requires a PROMPT or AI_ASSISTANT versionSource.')
  }
  const existingPage = await prisma.page.findFirst({
    where: { userId: req.user.id, projectId, slug },
    select: { id: true },
  })
  if (existingPage) {
    throw new ApiError(409, 'CONFLICT', `A page with the slug "${slug}" already exists in this ${projectId ? 'project' : 'account'}.`)
  }

  const page = await prisma.$transaction(async (tx) => {
    const createdPage = await tx.page.create({
      data: {
        name,
        slug,
        themeId,
        projectId,
        contentJson,
        userId: req.user.id,
        ...(req.body?.status === undefined ? {} : { status: requireStatus(req.body.status) }),
      },
    })
    await tx.pageVersion.create({
      data: {
        pageId: createdPage.id,
        version: createdPage.version,
        contentJson,
        source: versionSource,
        prompt: sourcePrompt,
      },
    })
    return createdPage
  })
  res.status(201).json({ data: page })
}))

router.get('/:id/versions', asyncHandler(async (req, res) => {
  await requireOwnedPage(req.params.id, req.user.id)
  const versions = await prisma.pageVersion.findMany({
    where: { pageId: req.params.id },
    orderBy: { version: 'desc' },
  })
  res.json({ data: versions })
}))

router.post('/:id/versions/:version/restore', asyncHandler(async (req, res) => {
  await requireOwnedPage(req.params.id, req.user.id)
  const version = requireVersionNumber(req.params.version)
  const snapshot = await prisma.pageVersion.findUnique({
    where: { pageId_version: { pageId: req.params.id, version } },
  })
  if (!snapshot) {
    throw new ApiError(404, 'NOT_FOUND', 'Page version was not found.')
  }

  const page = await prisma.$transaction(async (tx) => {
    const restoredPage = await tx.page.update({
      where: { id: req.params.id },
      data: {
        contentJson: snapshot.contentJson,
        version: { increment: 1 },
      },
    })
    await tx.pageVersion.create({
      data: {
        pageId: restoredPage.id,
        version: restoredPage.version,
        contentJson: snapshot.contentJson,
        source: 'RESTORE',
      },
    })
    return restoredPage
  })
  res.json({ data: page })
}))

router.get('/:id', asyncHandler(async (req, res) => {
  const page = await prisma.page.findFirst({
    where: { id: req.params.id, userId: req.user.id },
    include: {
      theme: { select: { id: true, name: true, slug: true } },
      project: { select: { id: true, name: true, slug: true } },
    },
  })
  if (!page) {
    throw new ApiError(404, 'NOT_FOUND', 'Page was not found.')
  }
  res.json({ data: page })
}))

router.patch('/:id', asyncHandler(async (req, res) => {
  const data = {}
  if (Object.hasOwn(req.body ?? {}, 'name')) data.name = requireText(req.body.name, 'name')
  if (Object.hasOwn(req.body ?? {}, 'slug')) data.slug = requireText(req.body.slug, 'slug')
  if (Object.hasOwn(req.body ?? {}, 'themeId')) {
    data.themeId = requireText(req.body.themeId, 'themeId')
    await requireOwnedTheme(data.themeId, req.user.id)
  }
  if (Object.hasOwn(req.body ?? {}, 'projectId')) {
    data.projectId = req.body.projectId === null
      ? null
      : requireText(req.body.projectId, 'projectId')
    if (data.projectId) await requireOwnedProject(data.projectId, req.user.id)
  }
  if (Object.hasOwn(req.body ?? {}, 'contentJson')) {
    data.contentJson = requireJson(req.body.contentJson, 'contentJson')
    data.version = { increment: 1 }
  }
  if (
    !Object.hasOwn(data, 'contentJson')
    && (Object.hasOwn(req.body ?? {}, 'versionSource') || Object.hasOwn(req.body ?? {}, 'sourcePrompt'))
  ) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'versionSource and sourcePrompt can only be provided when updating contentJson.')
  }
  const versionSource = Object.hasOwn(data, 'contentJson')
    ? requireVersionSource(req.body?.versionSource)
    : null
  const sourcePrompt = Object.hasOwn(data, 'contentJson')
    ? requireSourcePrompt(req.body?.sourcePrompt)
    : null
  if (sourcePrompt && versionSource === 'BUILDER') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'sourcePrompt requires a PROMPT or AI_ASSISTANT versionSource.')
  }
  if (Object.hasOwn(req.body ?? {}, 'status')) data.status = requireStatus(req.body.status)
  if (Object.keys(data).length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Provide at least one field to update.')
  }

  const currentPage = await requireOwnedPage(req.params.id, req.user.id)
  if (Object.hasOwn(data, 'slug') || Object.hasOwn(data, 'projectId')) {
    const targetSlug = data.slug || currentPage.slug
    const targetProjectId = Object.hasOwn(data, 'projectId') ? data.projectId : currentPage.projectId
    const duplicatePage = await prisma.page.findFirst({
      where: {
        userId: req.user.id,
        projectId: targetProjectId,
        slug: targetSlug,
        id: { not: req.params.id },
      },
      select: { id: true },
    })
    if (duplicatePage) {
      throw new ApiError(409, 'CONFLICT', `A page with the slug "${targetSlug}" already exists in this ${targetProjectId ? 'project' : 'account'}.`)
    }
  }
  const page = await prisma.$transaction(async (tx) => {
    const updatedPage = await tx.page.update({
      where: { id: req.params.id },
      data,
    })
    if (Object.hasOwn(data, 'contentJson')) {
      await tx.pageVersion.create({
        data: {
          pageId: updatedPage.id,
          version: updatedPage.version,
          contentJson: data.contentJson,
          source: versionSource,
          prompt: sourcePrompt,
        },
      })
    }
    return updatedPage
  })
  res.json({ data: page })
}))

router.post('/:id/publish', asyncHandler(async (req, res) => {
  await requireOwnedPage(req.params.id, req.user.id)
  const page = await prisma.page.update({
    where: { id: req.params.id },
    data: { status: 'PUBLISHED' },
  })
  res.json({ data: page })
}))

router.delete('/:id', asyncHandler(async (req, res) => {
  await requireOwnedPage(req.params.id, req.user.id)
  await prisma.page.delete({ where: { id: req.params.id } })
  res.status(204).end()
}))

export default router
