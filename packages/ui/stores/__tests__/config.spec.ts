import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { themes } from '~/constants'
import { useConfigStore } from '../config'

const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value
    },
    removeItem: (key: string) => {
      delete store[key]
    },
    clear: () => {
      store = {}
    },
    get length() {
      return Object.keys(store).length
    },
    key: (i: number) => Object.keys(store)[i] ?? null,
  }
})()

vi.stubGlobal('localStorage', localStorageMock)

describe('proxies display mode migration', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorageMock.clear()
  })

  it('migrates the removed chips mode to card mode', async () => {
    localStorage.setItem('proxiesDisplayMode', 'chipsMode')

    const store = useConfigStore()

    expect(store.proxiesDisplayMode).toBe('cardMode')
    await nextTick()
    expect(localStorage.getItem('proxiesDisplayMode')).toBe('cardMode')
  })
})

describe('connections display mode migration', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorageMock.clear()
  })

  it('defaults to auto when no legacy or new key is present', () => {
    const store = useConfigStore()
    expect(store.connectionsDisplayMode).toBe('auto')
  })

  it('migrates legacy useMobileConnectionsTable=true to table', () => {
    localStorage.setItem('useMobileConnectionsTable', 'true')

    const store = useConfigStore()

    expect(store.connectionsDisplayMode).toBe('table')
    expect(localStorage.getItem('useMobileConnectionsTable')).toBeNull()
  })

  it('migrates legacy useMobileConnectionsTable=false to auto', () => {
    localStorage.setItem('useMobileConnectionsTable', 'false')

    const store = useConfigStore()

    expect(store.connectionsDisplayMode).toBe('auto')
    expect(localStorage.getItem('useMobileConnectionsTable')).toBeNull()
  })

  it('preserves an already-set new key over a legacy key (new wins)', () => {
    // VueUse's default string serializer is identity (no JSON encoding),
    // so the stored value is the raw string, not JSON-quoted.
    localStorage.setItem('connectionsDisplayMode', 'card')
    localStorage.setItem('useMobileConnectionsTable', 'true')

    const store = useConfigStore()

    expect(store.connectionsDisplayMode).toBe('card')
  })
})

describe('resolveLatencyTestUrl (latencyTestUrlSource, #2082)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorageMock.clear()
  })

  it("defaults to 'core': the group's testUrl wins, dashboard url is the fallback", () => {
    const store = useConfigStore()

    expect(store.latencyTestUrlSource).toBe('core')
    expect(store.resolveLatencyTestUrl('https://group.test/204')).toBe(
      'https://group.test/204',
    )
    expect(store.resolveLatencyTestUrl(null)).toBe(store.urlForLatencyTest)
    expect(store.resolveLatencyTestUrl('')).toBe(store.urlForLatencyTest)
  })

  it("in 'dashboard' mode the dashboard url always overrides the group testUrl", () => {
    const store = useConfigStore()
    store.latencyTestUrlSource = 'dashboard'

    expect(store.resolveLatencyTestUrl('https://group.test/204')).toBe(
      store.urlForLatencyTest,
    )
    expect(store.resolveLatencyTestUrl(null)).toBe(store.urlForLatencyTest)
  })
})

describe('curated themes & performance-first defaults', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorageMock.clear()
  })

  it('ships only the 4 curated Google & GitHub themes with Google Light as default', () => {
    expect(themes).toEqual([
      'google-light',
      'github-light',
      'google-dark',
      'github-dark',
    ])

    const store = useConfigStore()
    expect(store.curTheme).toBe('google-light')
    expect(store.favDayTheme).toBe('google-light')
    expect(store.favNightTheme).toBe('google-dark')
    expect(store.defaultPage).toBe('proxies')
    expect(store.enableDataUsageTracking).toBe(false)
  })

  it('migrates retired legacy themes cleanly', () => {
    localStorage.setItem('theme', 'catppuccin-latte')
    localStorage.setItem('favDayTheme', 'catppuccin-latte')
    localStorage.setItem('favNightTheme', 'sunset')

    const store = useConfigStore()
    expect(store.curTheme).toBe('google-light')
    expect(store.favDayTheme).toBe('google-light')
    expect(store.favNightTheme).toBe('google-dark')
  })

  it('migrates retired dark themes to google-dark', () => {
    localStorage.setItem('theme', 'sunset')

    const store = useConfigStore()
    expect(store.curTheme).toBe('google-dark')
  })

  it('keeps proxy search queries in-memory without writing localStorage', async () => {
    const store = useConfigStore()
    store.proxiesGroupNameFilter = 'jp'
    store.proxyGroupSearchQueries.PROXY = 'tokyo'
    await nextTick()

    expect(localStorage.getItem('proxiesGroupNameFilter')).toBeNull()
    expect(localStorage.getItem('proxyGroupSearchQueries')).toBeNull()
  })

  it('restores performance-first defaults in resetXdConfig', () => {
    const store = useConfigStore()
    store.curTheme = 'github-dark'
    store.defaultPage = 'overview'
    store.enableDataUsageTracking = true

    store.resetXdConfig()

    expect(store.curTheme).toBe('google-light')
    expect(store.favDayTheme).toBe('google-light')
    expect(store.favNightTheme).toBe('google-dark')
    expect(store.defaultPage).toBe('proxies')
    expect(store.enableDataUsageTracking).toBe(false)
  })
})
