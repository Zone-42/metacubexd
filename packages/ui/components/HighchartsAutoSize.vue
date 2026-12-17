<script setup lang="ts">
import type Highcharts from 'highcharts'
import { loadHighcharts } from '~/composables/useHighcharts'
import { getChartThemeColors } from '~/utils'

interface Props {
  options: Highcharts.Options
  isLoading?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  isLoading: false,
})

const containerRef = ref<HTMLDivElement>()
let chart: Highcharts.Chart | undefined
let hc: typeof Highcharts | undefined
let resizeObserver: ResizeObserver | undefined

const configStore = useConfigStore()
const documentVisibility = useDocumentVisibility()
let lastDataKey = ''
let lastCategoriesKey = ''
let lastTitleKey = ''
let pendingOptions: Highcharts.Options | null = null

function serializeSeries(series: Highcharts.Options['series']) {
  return JSON.stringify(
    (series ?? []).map((s) => {
      const seriesType = 'type' in s ? s.type : undefined
      return 'data' in s
        ? {
            type: seriesType,
            name: s.name,
            color: 'color' in s ? s.color : undefined,
            data: s.data,
          }
        : seriesType
    }),
  )
}

function getDefaultOptions(): Highcharts.Options {
  const themeColors = getChartThemeColors()

  return {
    chart: {
      animation: false,
      backgroundColor: themeColors.backgroundColor,
    },
    credits: {
      enabled: false,
    },
    accessibility: {
      enabled: false,
    },
    legend: {
      itemStyle: {
        color: themeColors.textColor,
      },
      itemHoverStyle: {
        color: themeColors.textColorHover,
      },
    },
    title: {
      style: {
        color: themeColors.textColor,
      },
    },
  }
}

onMounted(async () => {
  if (!containerRef.value) return

  hc = await loadHighcharts()
  // The component may have unmounted while Highcharts was loading.
  if (!containerRef.value) return

  const defaultOptions = getDefaultOptions()
  const mergedOptions = {
    ...defaultOptions,
    ...props.options,
    chart: {
      ...defaultOptions.chart,
      ...props.options.chart,
    },
  }

  chart = hc.chart(containerRef.value, mergedOptions)
  lastTitleKey = mergedOptions.title?.text ?? ''
  const initialXAxis = Array.isArray(mergedOptions.xAxis)
    ? mergedOptions.xAxis[0]
    : mergedOptions.xAxis
  lastCategoriesKey = JSON.stringify(initialXAxis?.categories ?? null)
  lastDataKey = serializeSeries(mergedOptions.series)

  // Track previous dimensions to avoid unnecessary resize
  let lastWidth = containerRef.value.clientWidth
  let lastHeight = containerRef.value.clientHeight

  resizeObserver = new ResizeObserver(() => {
    if (chart && containerRef.value) {
      const newWidth = containerRef.value.clientWidth
      const newHeight = containerRef.value.clientHeight

      // Only call setSize when dimensions actually change
      if (newWidth !== lastWidth || newHeight !== lastHeight) {
        lastWidth = newWidth
        lastHeight = newHeight
        chart.setSize(newWidth, newHeight, false)
      }
    }
  })

  resizeObserver.observe(containerRef.value)
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  chart?.destroy()
  // Null the ref so a queued requestAnimationFrame (theme watcher) can't call
  // .update() on a destroyed instance after the component unmounts.
  chart = undefined
})

function applyChartOptions(options: Highcharts.Options) {
  if (!chart) return

  const titleKey = options.title?.text ?? ''
  const xAxisOpt = Array.isArray(options.xAxis)
    ? options.xAxis[0]
    : options.xAxis
  const categories = xAxisOpt?.categories
  const categoriesKey = JSON.stringify(categories ?? null)
  const incomingSeries = options.series ?? []
  const dataKey = serializeSeries(incomingSeries)

  // Skip redraw completely when title, categories, and series data are unchanged
  if (
    titleKey === lastTitleKey &&
    categoriesKey === lastCategoriesKey &&
    dataKey === lastDataKey
  ) {
    return
  }

  // Fast path: update series data and categories in place without triggering
  // a full chart.update() teardown/restyle of titles, axes, and legends.
  const canFastUpdate =
    titleKey === lastTitleKey &&
    incomingSeries.length === chart.series.length &&
    incomingSeries.every(
      (s, i) =>
        'data' in s &&
        'type' in s &&
        chart!.series[i]?.type === s.type &&
        (!('color' in s) || chart!.series[i]?.color === s.color),
    )

  if (canFastUpdate) {
    if (categoriesKey !== lastCategoriesKey && categories && chart.xAxis[0]) {
      chart.xAxis[0].setCategories(categories, false)
    }
    incomingSeries.forEach((s, i) => {
      if ('data' in s && s.data !== undefined) {
        chart!.series[i]?.setData(
          s.data as Highcharts.PointOptionsType[],
          false,
          false,
          false,
        )
      }
    })
    chart.redraw(false)
  } else {
    chart.update(options, true, false, false)
  }

  lastTitleKey = titleKey
  lastCategoriesKey = categoriesKey
  lastDataKey = dataKey
}

// Update chart when options reference changes (shallow watch, visibility-gated)
watch(
  () => props.options,
  (options) => {
    if (!chart) return
    if (documentVisibility.value === 'hidden') {
      pendingOptions = options
      return
    }
    pendingOptions = null
    applyChartOptions(options)
  },
)

// Flush skipped chart update when tab returns to foreground
watch(documentVisibility, (visibility) => {
  if (visibility === 'visible' && pendingOptions && chart) {
    const next = pendingOptions
    pendingOptions = null
    applyChartOptions(next)
  }
})

// Update theme colors when theme changes
watch(
  () => configStore.curTheme,
  () => {
    // Wait for DOM to update with new theme before getting CSS variables
    requestAnimationFrame(() => {
      if (chart) {
        const themeColors = getChartThemeColors()

        chart.update(
          {
            chart: {
              backgroundColor: themeColors.backgroundColor,
            },
            title: { style: { color: themeColors.textColor } },
            legend: {
              itemStyle: { color: themeColors.textColor },
              itemHoverStyle: { color: themeColors.textColorHover },
            },
            xAxis: {
              labels: { style: { color: themeColors.textColor } },
              lineColor: themeColors.lineColor,
              tickColor: themeColors.tickColor,
            },
            yAxis: {
              labels: { style: { color: themeColors.textColor } },
              gridLineColor: themeColors.gridLineColor,
            },
          },
          true,
          false,
          false,
        )
      }
    })
  },
)
</script>

<template>
  <div class="relative h-full w-full">
    <div
      v-if="isLoading"
      class="absolute inset-0 flex items-center justify-center"
    >
      <span
        class="inline-block size-10 bg-base-content [mask-image:url(&quot;data:image/svg+xml,%3Csvg_xmlns='http://www.w3.org/2000/svg'_viewBox='0_0_24_24'%3E%3Ccircle_cx='4'_cy='12'_r='2'_fill='currentColor'%3E%3Canimate_attributeName='opacity'_dur='0.75s'_values='1;0.5;1'_repeatCount='indefinite'_begin='0'/%3E%3C/circle%3E%3Ccircle_cx='12'_cy='12'_r='2'_fill='currentColor'%3E%3Canimate_attributeName='opacity'_dur='0.75s'_values='1;0.5;1'_repeatCount='indefinite'_begin='0.15s'/%3E%3C/circle%3E%3Ccircle_cx='20'_cy='12'_r='2'_fill='currentColor'%3E%3Canimate_attributeName='opacity'_dur='0.75s'_values='1;0.5;1'_repeatCount='indefinite'_begin='0.3s'/%3E%3C/circle%3E%3C/svg%3E&quot;)] [mask-size:contain] [mask-position:center] [mask-repeat:no-repeat]"
      />
    </div>
    <div
      ref="containerRef"
      class="h-full w-full transition-opacity duration-200 ease-in-out"
      :class="{ 'opacity-0': isLoading }"
    />
  </div>
</template>
