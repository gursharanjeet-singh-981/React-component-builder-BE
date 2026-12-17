export function getAiProviderErrorStatus(error, fallbackStatus = 502) {
  const status = Number(error?.status)
  if (!Number.isInteger(status) || status < 400 || status === 401 || status === 403) {
    return fallbackStatus
  }
  return status
}
