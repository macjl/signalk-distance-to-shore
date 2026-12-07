'use strict'

const { createChartResourceCoastIndex } = require('./lib/coast-index')
const { createAccessRequestManager, isAuthRequiredError } = require('./lib/access-request')
const { buildSchema } = require('./lib/plugin-schema')

const PLUGIN_ID = 'distance-to-shore'
const PUBLISH_SOURCE = 'signalk-distance-to-shore'
const INPUT_POSITION_PATH = 'navigation.position'
const PUBLISHED_PATHS = {
  distance: 'navigation.distanceToShore',
  closestPoint: 'navigation.shore.closestPoint',
  bearingTrue: 'navigation.shore.bearingTrue'
}

const DEFAULT_OPTIONS = {
  chartResourceId: 'world-display-z0-z11-runtime-z12',
  signalKAccessToken: '',
  tickIntervalMs: 1000,
  searchRadiusKm: 1000
}

module.exports = function createPlugin (app) {
  let options = DEFAULT_OPTIONS
  let timer = null
  let coastIndex = null
  let accessManager = null
  let accessToken = ''
  let runtime = inactiveRuntime()
  let tickRunning = false

  const plugin = {
    id: PLUGIN_ID,
    name: 'Distance To Shore',
    description: 'Publishes distance from navigation.position to the nearest known coastline.',
    schema: buildSchema,
    start,
    stop
  }

  return plugin

  function start (pluginOptions) {
    options = normalizeOptions(mergeOptions(DEFAULT_OPTIONS, pluginOptions || {}), app.config?.settings?.port)
    runtime = inactiveRuntime()

    if (!options.chartResourceId) {
      runtime.status = 'error'
      runtime.error = 'No chart resource selected'
      setStatus()
      return
    }

    accessManager = createAccessRequestManager({
      app,
      pluginId: PLUGIN_ID,
      signalKBaseUrl: options.signalKBaseUrl,
      fetchImpl: options.fetchImpl,
      stateFile: options.accessStateFile,
      description: 'Signal K Distance To Shore coastline resource reader'
    })
    accessToken = options.signalKAccessToken || process.env.SIGNALK_DISTANCE_TO_SHORE_TOKEN || process.env.SIGNALK_ACCESS_TOKEN || accessManager.getStoredToken()
    createCoastIndex()
    runtime.dataSource = `chart:${options.chartResourceId}`

    tick()
    timer = setInterval(() => { tick() }, options.tickIntervalMs)
    setStatus()
  }

  function stop () {
    if (timer) clearInterval(timer)
    timer = null
    coastIndex = null
    accessManager = null
    accessToken = ''
    runtime.status = 'inactive'
    setStatus()
  }

  async function tick () {
    if (tickRunning) return
    if (!coastIndex && runtime.status !== 'waitingForAccessApproval') return
    tickRunning = true
    try {
      if (runtime.status === 'waitingForAccessApproval') {
        await pollAccessApproval()
        return
      }

      const position = readPosition(INPUT_POSITION_PATH)
      if (!position) {
        runtime.status = 'waitingForPosition'
        setStatus()
        return
      }

      const nearest = await coastIndex.findNearest(position, {
        searchRadiusMeters: options.searchRadiusKm * 1000
      })

      if (!nearest) {
        runtime.status = 'outOfRange'
        runtime.position = position
        runtime.distanceToShore = null
        setStatus()
        return
      }

      runtime.status = 'ok'
      runtime.position = position
      runtime.distanceToShore = nearest.distance
      runtime.closestPoint = nearest.closestPoint
      runtime.bearingTrue = nearest.bearingTrue
      runtime.tileId = nearest.tileId
      publishNearest(nearest)
      setStatus()
    } catch (error) {
      if (isAuthRequiredError(error)) {
        await startAccessRequest(error)
        return
      }

      runtime.status = 'error'
      runtime.error = error.message
      app.error && app.error(`Distance To Shore tick failed: ${error.message}`)
      setStatus()
    } finally {
      tickRunning = false
    }
  }

  function createCoastIndex () {
    coastIndex = createChartResourceCoastIndex({
      resourceId: options.chartResourceId,
      signalKBaseUrl: options.signalKBaseUrl,
      fetchImpl: options.fetchImpl,
      accessToken
    })
  }

  async function startAccessRequest (error) {
    if (!accessManager) throw error

    accessManager.clearToken()
    accessToken = ''
    coastIndex = null

    try {
      const reply = await accessManager.requestAccess()
      if (reply.state === 'APPROVED') {
        accessToken = reply.accessToken
        createCoastIndex()
        runtime.status = 'accessApproved'
        runtime.error = ''
      } else if (reply.state === 'PENDING') {
        runtime.status = 'waitingForAccessApproval'
        runtime.accessClientId = reply.clientId
        runtime.accessRequestHref = reply.href
        runtime.error = ''
      } else if (reply.state === 'DENIED') {
        runtime.status = 'accessDenied'
        runtime.error = 'Signal K device access request was denied'
      } else {
        runtime.status = 'accessError'
        runtime.error = reply.message || 'Signal K device access request failed'
      }
    } catch (requestError) {
      runtime.status = 'accessError'
      runtime.error = requestError.message
      app.error && app.error(`Distance To Shore access request failed: ${requestError.message}`)
    } finally {
      setStatus()
    }
  }

  async function pollAccessApproval () {
    if (!accessManager) return

    const reply = await accessManager.pollAccessRequest()
    if (reply.state === 'PENDING') {
      runtime.accessClientId = reply.clientId
      runtime.accessRequestHref = reply.href
      setStatus()
      return
    }

    if (reply.state === 'APPROVED') {
      accessToken = reply.accessToken
      createCoastIndex()
      runtime.status = 'accessApproved'
      runtime.error = ''
      setStatus()
      return
    }

    if (reply.state === 'DENIED') {
      runtime.status = 'accessDenied'
      runtime.error = 'Signal K device access request was denied'
      setStatus()
      return
    }

    runtime.status = 'accessError'
    runtime.error = reply.message || 'Signal K device access request failed'
    setStatus()
  }

  function readPosition (path) {
    if (!path || typeof app.getSelfPath !== 'function') return null
    const value = app.getSelfPath(`${path}.value`)
    if (!value || !Number.isFinite(value.latitude) || !Number.isFinite(value.longitude)) return null

    return {
      latitude: value.latitude,
      longitude: value.longitude
    }
  }

  function publishNearest (nearest) {
    publish([
      { path: PUBLISHED_PATHS.distance, value: nearest.distance },
      { path: PUBLISHED_PATHS.closestPoint, value: nearest.closestPoint },
      { path: PUBLISHED_PATHS.bearingTrue, value: nearest.bearingTrue }
    ])
  }

  function publish (values) {
    if (!app.handleMessage) return
    const filteredValues = values.filter((entry) => entry.path)
    if (filteredValues.length === 0) return

    app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          $source: PUBLISH_SOURCE,
          values: filteredValues
        }
      ]
    })
  }

  function setStatus () {
    if (typeof app.setPluginStatus !== 'function') return

    if (runtime.status === 'ok') {
      app.setPluginStatus(`Distance to shore ${runtime.distanceToShore.toFixed(1)} m`)
    } else if (runtime.status === 'outOfRange') {
      app.setPluginStatus('No coastline found within search radius')
    } else if (runtime.status === 'waitingForPosition') {
      app.setPluginStatus('Waiting for navigation.position')
    } else if (runtime.status === 'waitingForAccessApproval') {
      app.setPluginStatus(`Waiting for Signal K access approval (${runtime.accessClientId})`)
    } else if (runtime.status === 'accessApproved') {
      app.setPluginStatus('Signal K access approved; waiting for next calculation')
    } else if (runtime.status === 'accessDenied') {
      app.setPluginStatus('Signal K access request denied')
    } else if (runtime.status === 'accessError') {
      app.setPluginStatus(`Access request error: ${runtime.error}`)
    } else if (runtime.status === 'error') {
      app.setPluginStatus(`Error: ${runtime.error}`)
    } else {
      app.setPluginStatus(runtime.status)
    }
  }
}

function inactiveRuntime () {
  return {
    status: 'inactive',
    dataSource: '',
    position: null,
    distanceToShore: null,
    closestPoint: null,
    bearingTrue: null,
    tileId: '',
    accessClientId: '',
    accessRequestHref: '',
    error: ''
  }
}

function mergeOptions (defaults, overrides) {
  return { ...defaults, ...overrides }
}

function normalizeOptions (rawOptions, configuredPort) {
  // searchRadiusKm is the current config key. Accept the legacy searchRadiusMeters key
  // (stored in configs saved before 0.2.0) by converting it to km if searchRadiusKm is absent.
  const legacyKm = Number.isFinite(rawOptions.searchRadiusMeters) ? rawOptions.searchRadiusMeters / 1000 : undefined
  const searchRadiusKm = Math.max(0.1, numberOr(rawOptions.searchRadiusKm ?? legacyKm, DEFAULT_OPTIONS.searchRadiusKm))
  return {
    ...rawOptions,
    chartResourceId: rawOptions.chartResourceId || DEFAULT_OPTIONS.chartResourceId,
    signalKBaseUrl: resolveSignalKBaseUrl(rawOptions.signalKBaseUrl, configuredPort),
    signalKAccessToken: typeof rawOptions.signalKAccessToken === 'string' ? rawOptions.signalKAccessToken.trim() : '',
    tickIntervalMs: Math.max(250, numberOr(rawOptions.tickIntervalMs, DEFAULT_OPTIONS.tickIntervalMs)),
    searchRadiusKm
  }
}

function resolveSignalKBaseUrl (override, configuredPort) {
  const explicitUrl = typeof override === 'string' ? override.trim() : ''
  if (explicitUrl) return explicitUrl

  // Match Signal K's HTTP port precedence without waiting for the listener to bind.
  const port = validPort(process.env.PORT) || validPort(configuredPort) || 3000
  return `http://127.0.0.1:${port}`
}

function validPort (value) {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined
}

function numberOr (value, fallback) {
  return Number.isFinite(value) ? value : fallback
}
