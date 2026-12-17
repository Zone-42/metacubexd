import type { Log, MemoryData, TrafficData, WsMsg } from '~/types'
import { getCurrentScope, onScopeDispose } from 'vue'
import { useMockMode } from './useApi'
import { useMockData } from './useMockData'

// Delay before retrying after an unexpected socket close (e.g. "Restart Core").
const RECONNECT_DELAY = 3000

const CONNECTIONS_ROUTES = new Set([
  '/connections',
  '/overview',
  '/traffic',
  '/data-usage',
])

function normalizePath(path: string | undefined): string {
  if (!path) return ''
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

export function useBackendWebSocket() {
  const endpointStore = useEndpointStore()
  const connectionsStore = useConnectionsStore()
  const globalStore = useGlobalStore()
  const logsStore = useLogsStore()
  const configStore = useConfigStore()
  const kernelStore = useKernelStore()
  const { hasFeature } = useControlInfo()
  const route = typeof useRoute === 'function' ? useRoute() : null

  // In the desktop app the Clash API is served by the managed kernel; when the
  // kernel is stopped that port is closed, so opening (or reconnecting) any
  // socket just loops on ERR_CONNECTION_REFUSED. Only talk to it while the
  // kernel is running. The web dashboard has no kernel-control feature, so this
  // is always true there — preserving the original always-connect behavior.
  const kernelAllowsConnection = () =>
    !hasFeature('kernel-control') || kernelStore.state?.status === 'running'

  const currentPath = computed(() => normalizePath(route?.path))

  const isDocumentHidden = ref(
    typeof document !== 'undefined' && document.visibilityState === 'hidden',
  )
  const onVisibilityChange = () => {
    isDocumentHidden.value =
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
  }

  // WebSocket connections
  let connectionsWs: WebSocket | null = null
  let trafficWs: WebSocket | null = null
  let memoryWs: WebSocket | null = null
  let logsWs: WebSocket | null = null

  // Mock mode intervals
  let mockInterval: ReturnType<typeof setInterval> | null = null

  // Auto-reconnect bookkeeping
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let connectionRequested = false
  let generation = 0
  const endpointIdentity = () =>
    JSON.stringify([
      endpointStore.selectedEndpoint,
      endpointStore.currentEndpoint?.url,
      endpointStore.currentEndpoint?.secret,
    ])

  const shouldConnectTraffic = () =>
    connectionRequested && !isDocumentHidden.value && kernelAllowsConnection()

  const shouldConnectMemory = () =>
    connectionRequested &&
    !isDocumentHidden.value &&
    kernelAllowsConnection() &&
    (currentPath.value === '/overview' ||
      Boolean(configStore.sidebarExpanded) ||
      Boolean(globalStore.trafficIndicatorExpanded))

  const shouldConnectConnections = () =>
    connectionRequested &&
    kernelAllowsConnection() &&
    (Boolean(configStore.enableDataUsageTracking) ||
      (!isDocumentHidden.value && CONNECTIONS_ROUTES.has(currentPath.value)))

  const shouldConnectLogs = () =>
    connectionRequested &&
    !isDocumentHidden.value &&
    kernelAllowsConnection() &&
    currentPath.value === '/logs'

  // Close a socket WITHOUT triggering its auto-reconnect handler. Used for
  // intentional teardown (reconnect, route leave, visibility pause, unmount),
  // so we don't reconnect a socket we closed on purpose.
  const closeWs = (ws: WebSocket | null) => {
    if (!ws) return
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
    ws.close()
  }

  const closeConnectionsWs = () => {
    if (connectionsWs) {
      closeWs(connectionsWs)
      connectionsWs = null
    }
    connectionsStore.setWsConnected?.(false)
  }

  const closeTrafficWs = () => {
    if (trafficWs) {
      closeWs(trafficWs)
      trafficWs = null
    }
  }

  const closeMemoryWs = () => {
    if (memoryWs) {
      closeWs(memoryWs)
      memoryWs = null
    }
  }

  const closeLogsWs = () => {
    if (logsWs) {
      closeWs(logsWs)
      logsWs = null
    }
  }

  // Debounced reconnect. A backend restart ("Restart Core") drops every open
  // socket at once, so coalesce into a single attempt; each failed attempt's
  // socket fires onclose again, so this keeps retrying until the backend is back.
  const scheduleReconnect = () => {
    if (useMockMode()) return
    if (reconnectTimer) return
    if (!connectionRequested) return
    if (!endpointStore.currentEndpoint) return
    if (!kernelAllowsConnection()) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      syncSockets()
    }, RECONNECT_DELAY)
  }

  const createWebSocket = (
    path: string,
    onMessage: (data: unknown) => void,
    onUnexpectedClose: (ws: WebSocket) => void,
  ) => {
    const endpoint = endpointStore.currentEndpoint
    if (!endpoint) return null

    const wsUrl = endpointStore.wsEndpointURL
    const secret = endpoint.secret

    const params = new URLSearchParams()
    if (secret) params.set('token', secret)

    const ws = new WebSocket(`${wsUrl}/${path}?${params.toString()}`)
    const ownGeneration = generation
    const ownEndpoint = endpointIdentity()
    const isCurrent = () =>
      ownGeneration === generation && ownEndpoint === endpointIdentity()

    ws.onmessage = (event) => {
      if (!isCurrent()) return
      try {
        const data = JSON.parse(event.data)
        onMessage(data)
      } catch {
        // Ignore parse errors
      }
    }

    ws.onerror = (error) => {
      if (!isCurrent()) return
      console.error(`WebSocket error for ${path}:`, error)
    }

    ws.onclose = () => {
      if (!isCurrent()) return
      onUnexpectedClose(ws)
      scheduleReconnect()
    }

    return ws
  }

  // Helper: create logs WebSocket
  const createLogsWebSocket = (): WebSocket | null => {
    const endpoint = endpointStore.currentEndpoint
    if (!endpoint) return null
    if (!shouldConnectLogs()) return null

    const wsUrl = endpointStore.wsEndpointURL
    const params = new URLSearchParams()
    if (endpoint.secret) params.set('token', endpoint.secret)
    params.set('level', configStore.logLevel)

    const ws = new WebSocket(`${wsUrl}/logs?${params.toString()}`)
    const ownGeneration = generation
    const ownEndpoint = endpointIdentity()
    const isCurrent = () =>
      ownGeneration === generation && ownEndpoint === endpointIdentity()
    ws.onmessage = (event) => {
      if (!isCurrent() || isDocumentHidden.value) return
      try {
        const data = JSON.parse(event.data) as Log
        logsStore.addLog(data)
      } catch {
        // Ignore parse errors
      }
    }

    ws.onclose = () => {
      if (!isCurrent()) return
      if (logsWs === ws) logsWs = null
      scheduleReconnect()
    }

    return ws
  }

  // Reconcile each stream against current route, visibility, and settings
  // without tearing down streams that should stay connected.
  const syncSockets = () => {
    if (useMockMode()) return

    if (
      !connectionRequested ||
      !endpointStore.currentEndpoint ||
      !kernelAllowsConnection()
    ) {
      closeConnectionsWs()
      closeTrafficWs()
      closeMemoryWs()
      closeLogsWs()
      return
    }

    // Connections WebSocket
    if (shouldConnectConnections()) {
      if (!connectionsWs) {
        connectionsWs = createWebSocket(
          'connections',
          (data: unknown) => {
            if (isDocumentHidden.value && !configStore.enableDataUsageTracking)
              return
            const wsMsg = data as WsMsg
            connectionsStore.updateFromWsMsg(wsMsg)
            if (wsMsg && !isDocumentHidden.value) {
              const connectionCount = wsMsg.connections?.length ?? 0
              globalStore.addConnectionCountDataPoint(
                Date.now(),
                connectionCount,
              )
            }
          },
          (ws) => {
            if (connectionsWs === ws) {
              connectionsWs = null
              connectionsStore.setWsConnected?.(false)
            }
          },
        )
        connectionsStore.setWsConnected?.(Boolean(connectionsWs))
      }
    } else {
      closeConnectionsWs()
    }

    // Traffic WebSocket
    if (shouldConnectTraffic()) {
      if (!trafficWs) {
        trafficWs = createWebSocket(
          'traffic',
          (data: unknown) => {
            if (isDocumentHidden.value) return
            const trafficData = data as TrafficData
            globalStore.setLatestTraffic(trafficData)
            globalStore.addTrafficDataPoint(
              Date.now(),
              trafficData.down,
              trafficData.up,
            )
          },
          (ws) => {
            if (trafficWs === ws) trafficWs = null
          },
        )
      }
    } else {
      closeTrafficWs()
    }

    // Memory WebSocket
    if (shouldConnectMemory()) {
      if (!memoryWs) {
        memoryWs = createWebSocket(
          'memory',
          (data: unknown) => {
            if (isDocumentHidden.value) return
            const memoryData = data as MemoryData
            globalStore.setLatestMemory(memoryData)
            if (memoryData.inuse > 0) {
              globalStore.addMemoryDataPoint(Date.now(), memoryData.inuse)
            }
          },
          (ws) => {
            if (memoryWs === ws) memoryWs = null
          },
        )
      }
    } else {
      closeMemoryWs()
    }

    // Logs WebSocket
    if (shouldConnectLogs()) {
      if (!logsWs) {
        logsWs = createLogsWebSocket()
      }
    } else {
      closeLogsWs()
    }
  }

  // Connect to needed WebSocket endpoints
  const connect = () => {
    disconnect()
    connectionRequested = true

    // In mock mode, use mock data instead of WebSocket
    if (useMockMode()) {
      const mockData = useMockData()

      // Immediately populate stores with mock data
      connectionsStore.setWsConnected?.(true)
      connectionsStore.updateFromWsMsg({
        connections: mockData.mockConnections,
        uploadTotal: mockData.mockTrafficStats.up,
        downloadTotal: mockData.mockTrafficStats.down,
      } as WsMsg)

      globalStore.setLatestTraffic(mockData.mockTrafficStats as TrafficData)
      globalStore.setLatestMemory(mockData.mockMemory as MemoryData)

      // Add initial chart data points for traffic, memory, and connections
      const now = Date.now()
      const baseConnectionCount = mockData.mockConnections.length
      for (let i = 30; i >= 0; i--) {
        const time = now - i * 1000
        const trafficDown =
          mockData.mockTrafficStats.down +
          Math.floor(Math.random() * 100000) -
          50000
        const trafficUp =
          mockData.mockTrafficStats.up +
          Math.floor(Math.random() * 20000) -
          10000
        const memoryValue =
          mockData.mockMemory.inuse +
          Math.floor(Math.random() * 5000000) -
          2500000
        // Simulate connection count fluctuation
        const connectionCount =
          baseConnectionCount + Math.floor(Math.random() * 10) - 5
        globalStore.addTrafficDataPoint(time, trafficDown, trafficUp)
        globalStore.addMemoryDataPoint(time, memoryValue)
        globalStore.addConnectionCountDataPoint(time, connectionCount)
      }

      // Add mock logs
      mockData.mockLogs.forEach((log) => {
        logsStore.addLog(log as Log)
      })

      // Simulate periodic updates for traffic/memory/connections
      mockInterval = setInterval(() => {
        if (isDocumentHidden.value) return
        const time = Date.now()
        // Simulate traffic fluctuation
        const trafficVariation = {
          up: mockData.mockTrafficStats.up + Math.floor(Math.random() * 10000),
          down:
            mockData.mockTrafficStats.down + Math.floor(Math.random() * 50000),
        }
        globalStore.setLatestTraffic(trafficVariation as TrafficData)
        globalStore.addTrafficDataPoint(
          time,
          trafficVariation.down,
          trafficVariation.up,
        )

        // Simulate memory fluctuation
        const memoryVariation = {
          inuse:
            mockData.mockMemory.inuse +
            Math.floor(Math.random() * 5000000) -
            2500000,
          oslimit: mockData.mockMemory.oslimit,
        }
        globalStore.setLatestMemory(memoryVariation as MemoryData)
        globalStore.addMemoryDataPoint(time, memoryVariation.inuse)

        // Simulate connection count fluctuation
        const connectionCount =
          mockData.mockConnections.length + Math.floor(Math.random() * 10) - 5
        globalStore.addConnectionCountDataPoint(time, connectionCount)
      }, 1000)

      return
    }

    syncSockets()
  }

  // Disconnect all WebSockets
  const disconnect = () => {
    connectionRequested = false
    generation++
    // Cancel any pending reconnect — this is an intentional teardown.
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    // Clear mock interval if in mock mode
    if (mockInterval) {
      clearInterval(mockInterval)
      mockInterval = null
    }

    closeConnectionsWs()
    closeTrafficWs()
    closeMemoryWs()
    closeLogsWs()
  }

  // Reconnect logs (e.g., when log level changes) — only while /logs is active.
  const reconnectLogs = () => {
    closeLogsWs()
    logsWs = useMockMode() ? null : createLogsWebSocket()
  }

  if (getCurrentScope()) {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    watch(
      endpointIdentity,
      () => {
        const reconnect = connectionRequested
        disconnect()
        globalStore.setLatestTraffic(null)
        globalStore.setLatestMemory(null)
        globalStore.clearChartHistory()
        logsStore.clearLogs()
        if (reconnect) connect()
      },
      { flush: 'sync' },
    )

    watch(
      [
        currentPath,
        () => configStore.sidebarExpanded,
        () => configStore.enableDataUsageTracking,
        () => globalStore.trafficIndicatorExpanded,
        isDocumentHidden,
      ],
      () => {
        if (connectionRequested && !useMockMode()) {
          syncSockets()
        }
      },
    )

    onScopeDispose(() => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      disconnect()
    })
  }

  return {
    connect,
    disconnect,
    reconnectLogs,
  }
}
