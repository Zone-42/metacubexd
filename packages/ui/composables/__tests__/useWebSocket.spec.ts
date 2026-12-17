import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, reactive } from 'vue'
import { useBackendWebSocket } from '../useWebSocket'

const mockUseMockMode = vi.fn()

vi.mock('../useApi', () => ({
  useMockMode: () => mockUseMockMode(),
}))

vi.mock('../useMockData', () => ({
  useMockData: () => ({
    mockConnections: [],
    mockTrafficStats: { up: 0, down: 0 },
    mockMemory: { inuse: 0, oslimit: 1 },
    mockLogs: [],
  }),
}))

class MockWebSocket {
  static instances: MockWebSocket[] = []

  onmessage: ((event: MessageEvent<string>) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: Event) => void) | null = null
  close = vi.fn()

  constructor(public url: string) {
    MockWebSocket.instances.push(this)
  }
}

const mockRoute = reactive({
  path: '/overview',
})

const mockEndpointStore = reactive({
  selectedEndpoint: 'endpoint-a',
  currentEndpoint: {
    url: 'http://localhost:9090',
    secret: 'secret',
  },
  get wsEndpointURL() {
    return this.currentEndpoint.url.replace(/^http/, 'ws')
  },
})

const mockConnectionsStore = {
  wsConnected: false,
  setWsConnected: vi.fn((connected: boolean) => {
    mockConnectionsStore.wsConnected = connected
  }),
  updateFromWsMsg: vi.fn(),
}

const mockGlobalStore = reactive({
  trafficIndicatorExpanded: false,
  setLatestTraffic: vi.fn(),
  setLatestMemory: vi.fn(),
  addTrafficDataPoint: vi.fn(),
  addMemoryDataPoint: vi.fn(),
  addConnectionCountDataPoint: vi.fn(),
  clearChartHistory: vi.fn(),
})

const mockLogsStore = {
  addLog: vi.fn(),
  clearLogs: vi.fn(),
}

const mockConfigStore = reactive({
  logLevel: 'info',
  sidebarExpanded: false,
  enableDataUsageTracking: false,
})

// Kernel-control gating (desktop). Defaults below (set in beforeEach) keep the
// composable in "web dashboard" mode — no kernel-control feature — so the
// existing connect/reconnect tests are unaffected.
let mockHasFeature: (f: string) => boolean = () => false
let mockKernelState: { status?: string } | null = null

vi.stubGlobal('WebSocket', MockWebSocket)
vi.stubGlobal('useRoute', () => mockRoute)
vi.stubGlobal('useEndpointStore', () => mockEndpointStore)
vi.stubGlobal('useConnectionsStore', () => mockConnectionsStore)
vi.stubGlobal('useGlobalStore', () => mockGlobalStore)
vi.stubGlobal('useLogsStore', () => mockLogsStore)
vi.stubGlobal('useConfigStore', () => mockConfigStore)
vi.stubGlobal('useControlInfo', () => ({
  hasFeature: (f: string) => mockHasFeature(f),
}))
// `state` is a getter so the composable reads the CURRENT kernel status each
// time (mirrors pinia reactivity), letting a test flip status mid-run.
vi.stubGlobal('useKernelStore', () => ({
  get state() {
    return mockKernelState
  },
}))

function setDocumentVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

function socketPaths(sockets: MockWebSocket[] = MockWebSocket.instances) {
  return sockets.map((s) => new URL(s.url).pathname)
}

function openSockets() {
  return MockWebSocket.instances.filter((s) => s.close.mock.calls.length === 0)
}

describe('composables/useWebSocket', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockWebSocket.instances = []
    mockUseMockMode.mockReturnValue(false)
    mockHasFeature = () => false
    mockKernelState = null
    mockRoute.path = '/overview'
    mockConfigStore.logLevel = 'info'
    mockConfigStore.sidebarExpanded = false
    mockConfigStore.enableDataUsageTracking = false
    mockGlobalStore.trafficIndicatorExpanded = false
    mockConnectionsStore.wsConnected = false
    mockEndpointStore.selectedEndpoint = 'endpoint-a'
    mockEndpointStore.currentEndpoint = {
      url: 'http://localhost:9090',
      secret: 'secret',
    }
    setDocumentVisibility('visible')
  })

  afterEach(() => {
    setDocumentVisibility('visible')
  })

  it('closes existing sockets before reconnecting', () => {
    const { connect } = useBackendWebSocket()

    connect()
    const firstSockets = [...MockWebSocket.instances]

    connect()

    // On /overview: /connections, /traffic, /memory (3 sockets; /logs stays closed)
    expect(firstSockets).toHaveLength(3)
    for (const socket of firstSockets) {
      expect(socket.close).toHaveBeenCalledTimes(1)
    }
    expect(MockWebSocket.instances).toHaveLength(6)
  })

  it('closes sockets when the owning effect scope is disposed', () => {
    const scope = effectScope()
    let firstSockets: MockWebSocket[] = []

    scope.run(() => {
      const { connect } = useBackendWebSocket()
      connect()
      firstSockets = [...MockWebSocket.instances]
    })

    scope.stop()

    expect(firstSockets).toHaveLength(3)
    for (const socket of firstSockets) {
      expect(socket.close).toHaveBeenCalledTimes(1)
    }
  })

  it('does not create a logs socket when reconnecting logs in mock mode', () => {
    mockUseMockMode.mockReturnValue(true)
    mockRoute.path = '/logs'

    const { reconnectLogs } = useBackendWebSocket()
    reconnectLogs()

    expect(MockWebSocket.instances).toHaveLength(0)
  })

  it.each(['id', 'url', 'secret'])(
    'reconnects and clears live data when the endpoint %s changes',
    async (field) => {
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())
      const previous = [...MockWebSocket.instances]
      const oldMessage = previous[0]!.onmessage
      const oldClose = previous[0]!.onclose
      if (field === 'id') mockEndpointStore.selectedEndpoint = 'endpoint-b'
      if (field === 'url') {
        mockEndpointStore.currentEndpoint.url = 'http://other.invalid:9090'
      }
      if (field === 'secret')
        mockEndpointStore.currentEndpoint.secret = 'rotated'
      oldMessage?.({ data: '{"connections":[]}' } as MessageEvent<string>)
      expect(mockConnectionsStore.updateFromWsMsg).not.toHaveBeenCalled()
      await nextTick()

      expect(MockWebSocket.instances).toHaveLength(6)
      for (const socket of previous) expect(socket.close).toHaveBeenCalledOnce()
      expect(mockGlobalStore.setLatestTraffic).toHaveBeenCalledWith(null)
      expect(mockGlobalStore.setLatestMemory).toHaveBeenCalledWith(null)
      expect(mockGlobalStore.clearChartHistory).toHaveBeenCalledOnce()
      expect(mockLogsStore.clearLogs).toHaveBeenCalledOnce()
      if (field === 'url')
        expect(MockWebSocket.instances[3]!.url).toContain(
          'ws://other.invalid:9090/',
        )
      if (field === 'secret')
        expect(MockWebSocket.instances[3]!.url).toContain('token=rotated')
      oldMessage?.({ data: '{"connections":[]}' } as MessageEvent<string>)
      oldClose?.(new Event('close'))
      expect(mockConnectionsStore.updateFromWsMsg).not.toHaveBeenCalled()
      scope.stop()
    },
  )

  it('keeps an intentionally disconnected session closed after an endpoint change', async () => {
    const scope = effectScope()
    scope.run(() => {
      const session = useBackendWebSocket()
      session.connect()
      session.disconnect()
    })
    mockEndpointStore.selectedEndpoint = 'endpoint-b'
    await nextTick()
    expect(MockWebSocket.instances).toHaveLength(3)
    scope.stop()
  })

  it('retains the stopped-kernel gate when an endpoint changes', async () => {
    mockHasFeature = (f) => f === 'kernel-control'
    mockKernelState = { status: 'stopped' }
    const scope = effectScope()
    scope.run(() => useBackendWebSocket().connect())
    mockEndpointStore.selectedEndpoint = 'endpoint-b'
    await nextTick()
    expect(MockWebSocket.instances).toHaveLength(0)
    scope.stop()
  })

  it('reconnects after an unexpected socket close (e.g. Restart Core)', async () => {
    vi.useFakeTimers()

    const { connect } = useBackendWebSocket()
    connect()
    expect(MockWebSocket.instances).toHaveLength(3)

    // The backend restarting drops every open socket at once.
    for (const socket of [...MockWebSocket.instances]) {
      socket.onclose?.(new Event('close'))
    }

    // Debounced into a single reconnect that rebuilds the active sockets
    // (3000ms RECONNECT_DELAY; advance past it).
    await vi.advanceTimersByTimeAsync(4000)

    expect(MockWebSocket.instances).toHaveLength(6)

    vi.useRealTimers()
  })

  it('does not reconnect after an intentional disconnect', async () => {
    vi.useFakeTimers()

    const { connect, disconnect } = useBackendWebSocket()
    connect()
    const sockets = [...MockWebSocket.instances]

    disconnect()
    // disconnect detaches each onclose handler, so firing them is a no-op.
    for (const socket of sockets) {
      socket.onclose?.(new Event('close'))
    }
    await vi.advanceTimersByTimeAsync(4000)

    expect(MockWebSocket.instances).toHaveLength(3)

    vi.useRealTimers()
  })

  describe('route-scoped lazy WebSockets & visibility gate', () => {
    it('opens ONLY /traffic on /proxies when data usage tracking and sidebar are off', () => {
      mockRoute.path = '/proxies'
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())

      expect(socketPaths(openSockets())).toEqual(['/traffic'])
      expect(mockConnectionsStore.wsConnected).toBe(false)
      scope.stop()
    })

    it('opens /logs only on /logs and closes it cleanly when leaving', async () => {
      mockRoute.path = '/proxies'
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())
      expect(socketPaths(openSockets())).toEqual(['/traffic'])

      mockRoute.path = '/logs'
      await nextTick()
      expect(socketPaths(openSockets())).toEqual(['/traffic', '/logs'])

      mockRoute.path = '/proxies'
      await nextTick()
      expect(socketPaths(openSockets())).toEqual(['/traffic'])
      // /traffic was kept open across route changes without reopening
      expect(socketPaths()).toEqual(['/traffic', '/logs'])
      scope.stop()
    })

    it('reconnectLogs only connects while on /logs', async () => {
      mockRoute.path = '/proxies'
      const scope = effectScope()
      let reconnectLogs!: () => void
      scope.run(() => {
        const ws = useBackendWebSocket()
        reconnectLogs = ws.reconnectLogs
        ws.connect()
      })

      reconnectLogs()
      expect(socketPaths(openSockets())).toEqual(['/traffic'])

      mockRoute.path = '/logs'
      await nextTick()
      mockConfigStore.logLevel = 'debug'
      reconnectLogs()
      expect(socketPaths(openSockets())).toEqual(['/traffic', '/logs'])
      expect(openSockets()[1]!.url).toContain('level=debug')
      scope.stop()
    })

    it('opens /memory on /overview or when sidebar is expanded', async () => {
      mockRoute.path = '/proxies'
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())
      expect(socketPaths(openSockets())).toEqual(['/traffic'])

      mockConfigStore.sidebarExpanded = true
      await nextTick()
      expect(socketPaths(openSockets())).toEqual(['/traffic', '/memory'])

      mockConfigStore.sidebarExpanded = false
      await nextTick()
      expect(socketPaths(openSockets())).toEqual(['/traffic'])

      mockRoute.path = '/overview'
      await nextTick()
      expect(socketPaths(openSockets()).sort()).toEqual([
        '/connections',
        '/memory',
        '/traffic',
      ])
      scope.stop()
    })

    it('opens /connections on /connections, /traffic, /data-usage, or when enableDataUsageTracking is true', async () => {
      mockRoute.path = '/proxies'
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())
      expect(socketPaths(openSockets())).toEqual(['/traffic'])

      for (const path of ['/connections', '/traffic', '/data-usage']) {
        mockRoute.path = path
        await nextTick()
        expect(socketPaths(openSockets()).sort()).toEqual([
          '/connections',
          '/traffic',
        ])
        expect(mockConnectionsStore.wsConnected).toBe(true)

        mockRoute.path = '/proxies'
        await nextTick()
        expect(socketPaths(openSockets())).toEqual(['/traffic'])
        expect(mockConnectionsStore.wsConnected).toBe(false)
      }

      mockConfigStore.enableDataUsageTracking = true
      await nextTick()
      expect(socketPaths(openSockets()).sort()).toEqual([
        '/connections',
        '/traffic',
      ])
      expect(mockConnectionsStore.wsConnected).toBe(true)
      scope.stop()
    })

    it('pauses non-tracking streams when document is hidden and resumes when visible', async () => {
      mockRoute.path = '/overview'
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())
      expect(socketPaths(openSockets()).sort()).toEqual([
        '/connections',
        '/memory',
        '/traffic',
      ])

      setDocumentVisibility('hidden')
      await nextTick()
      expect(openSockets()).toHaveLength(0)

      setDocumentVisibility('visible')
      await nextTick()
      expect(socketPaths(openSockets()).sort()).toEqual([
        '/connections',
        '/memory',
        '/traffic',
      ])
      scope.stop()
    })

    it('skips initial zero-byte memory samples in chart history while plotting steady non-zero ticks', () => {
      mockRoute.path = '/overview'
      const scope = effectScope()
      scope.run(() => useBackendWebSocket().connect())

      const memorySocket = openSockets().find(
        (s) => new URL(s.url).pathname === '/memory',
      )!
      memorySocket.onmessage?.({
        data: '{"inuse":0,"oslimit":0}',
      } as MessageEvent<string>)
      expect(mockGlobalStore.addMemoryDataPoint).not.toHaveBeenCalled()

      memorySocket.onmessage?.({
        data: '{"inuse":41943040,"oslimit":0}',
      } as MessageEvent<string>)
      memorySocket.onmessage?.({
        data: '{"inuse":41943040,"oslimit":0}',
      } as MessageEvent<string>)
      expect(mockGlobalStore.addMemoryDataPoint).toHaveBeenCalledTimes(2)
      expect(mockGlobalStore.setLatestMemory).toHaveBeenCalledTimes(3)
      scope.stop()
    })
  })

  describe('desktop kernel-control gating', () => {
    it('opens no sockets when kernel-controlled and the kernel is not running', () => {
      mockHasFeature = (f) => f === 'kernel-control'
      mockKernelState = { status: 'stopped' }

      const { connect } = useBackendWebSocket()
      connect()

      // Clash API port is closed while the kernel is down — stay silent instead
      // of reconnect-looping on ERR_CONNECTION_REFUSED.
      expect(MockWebSocket.instances).toHaveLength(0)
    })

    it('opens no logs socket via reconnectLogs while the kernel is stopped', () => {
      mockHasFeature = (f) => f === 'kernel-control'
      mockKernelState = { status: 'stopped' }
      mockRoute.path = '/logs'

      const { reconnectLogs } = useBackendWebSocket()
      reconnectLogs()

      expect(MockWebSocket.instances).toHaveLength(0)
    })

    it('opens sockets when kernel-controlled and the kernel is running', () => {
      mockHasFeature = (f) => f === 'kernel-control'
      mockKernelState = { status: 'running' }

      const { connect } = useBackendWebSocket()
      connect()

      expect(MockWebSocket.instances).toHaveLength(3)
    })

    it('does not reconnect once the kernel has stopped', async () => {
      vi.useFakeTimers()
      mockHasFeature = (f) => f === 'kernel-control'
      mockKernelState = { status: 'running' }

      const { connect } = useBackendWebSocket()
      connect()
      expect(MockWebSocket.instances).toHaveLength(3)

      // Kernel stops: its API port closes, dropping every socket.
      mockKernelState = { status: 'stopped' }
      for (const socket of [...MockWebSocket.instances]) {
        socket.onclose?.(new Event('close'))
      }
      await vi.advanceTimersByTimeAsync(4000)

      // No reconnect attempt while the kernel is down.
      expect(MockWebSocket.instances).toHaveLength(3)

      vi.useRealTimers()
    })
  })
})
