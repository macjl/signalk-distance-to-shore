'use strict'

const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const test = require('node:test')
const createPlugin = require('../index')

const chartPath = '/signalk/v2/api/resources/charts/test-coastline'
const accessPath = '/signalk/v1/access/requests'

const scenarios = [
  {
    label: 'PORT takes precedence over the saved port',
    envPort: '80',
    savedPort: 3080,
    baseUrl: 'http://127.0.0.1:80'
  },
  {
    label: 'the saved port is used when PORT is unset',
    savedPort: 3080,
    baseUrl: 'http://127.0.0.1:3080'
  },
  {
    label: 'an explicit URL takes precedence over both port settings',
    envPort: '80',
    savedPort: 3080,
    explicitUrl: 'https://signalk.test:3443',
    baseUrl: 'https://signalk.test:3443'
  },
  {
    label: 'a blank override and an invalid PORT fall back to the saved port',
    envPort: 'not-a-port',
    savedPort: 3080,
    explicitUrl: ' ',
    baseUrl: 'http://127.0.0.1:3080'
  },
  {
    label: 'port 3000 remains the default',
    baseUrl: 'http://127.0.0.1:3000'
  }
]

for (const { label, envPort, savedPort, explicitUrl, baseUrl } of scenarios) {
  test(label + ' for both chart lookup and access requests', async (t) => {
    const originalPort = process.env.PORT
    if (envPort === undefined) delete process.env.PORT
    else process.env.PORT = envPort

    const stateDir = mkdtempSync(join(tmpdir(), 'signalk-shore-port-'))
    const calls = []
    let status
    const plugin = createPlugin({
      config: savedPort === undefined ? undefined : { settings: { port: savedPort } },
      getSelfPath: () => ({ latitude: 0, longitude: 0 }),
      setPluginStatus: (value) => { status = value }
    })

    t.after(() => {
      plugin.stop()
      if (originalPort === undefined) delete process.env.PORT
      else process.env.PORT = originalPort
      rmSync(stateDir, { recursive: true, force: true })
    })

    plugin.start({
      chartResourceId: 'test-coastline',
      signalKBaseUrl: explicitUrl,
      accessStateFile: join(stateDir, 'access.json'),
      tickIntervalMs: 10000,
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method || 'GET' })
        if (new URL(url).pathname === chartPath) return new Response(null, { status: 401 })
        return new Response(JSON.stringify({ state: 'PENDING', href: accessPath + '/1' }), { status: 202 })
      }
    })

    for (let i = 0; i < 100 && !status?.startsWith('Waiting for Signal K access approval'); i++) {
      await delay(10)
    }

    assert.deepEqual(calls, [
      { url: new URL(chartPath, baseUrl).href, method: 'GET' },
      { url: new URL(accessPath, baseUrl).href, method: 'POST' }
    ])
    assert.match(status, /^Waiting for Signal K access approval/)
  })
}
