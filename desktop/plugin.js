import { host, useValue, useQuery, queryClient, STATUSBAR_AREAS } from '@hermes/plugin-sdk'
import { useEffect } from 'react'
import { jsx } from 'react/jsx-runtime'

const NAMES = {
  'openai-codex': 'Codex',
  'opencode-go': 'OpenCode Go',
  anthropic: 'Claude',
  openrouter: 'OpenRouter',
  nous: 'Nous',
}

const BALANCE_LINE = /^(?:Credits balance|Total usable|Top-up credits|Subscription credits):\s*\$?([\d,.]+)/

export function providerLabel(provider) {
  const name = String(provider || '').trim()
  if (NAMES[name]) return NAMES[name]
  const words = name.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
  return words || 'Provider'
}

export function resetText(value, now = Date.now()) {
  const delta = Date.parse(value) - now
  if (!Number.isFinite(delta)) return ''
  if (delta <= 0) return 'reset due'
  const minutes = Math.ceil(delta / 60000)
  if (minutes >= 1440) return `resets in ${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
  return minutes >= 60 ? `resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m` : `resets in ${minutes}m`
}

/**
 * Turn one `/quota` payload into the chip's one line plus its hover breakdown.
 * The most depleted window is always the headline: showing the healthiest
 * window can hide an exhausted one.
 */
export function describeQuota(data, now = Date.now()) {
  const name = providerLabel(data?.provider)
  if (!data?.available) {
    return { text: `${name} · quota unavailable`, title: data?.reason || 'Quota could not be read.', low: false }
  }
  const windows = (data.windows || []).filter(
    w => typeof w.used_percent === 'number' && Number.isFinite(w.used_percent),
  )
  const details = data.details || []
  const lines = windows.map(w => {
    const reset = w.reset_at ? ` · ${resetText(w.reset_at, now)}` : ''
    const detail = w.detail ? ` · ${w.detail}` : ''
    return `${w.label}: ${Math.max(0, Math.round(100 - w.used_percent))}% left${reset}${detail}`
  })
  const limiting = windows.reduce((worst, w) => (!worst || w.used_percent > worst.used_percent ? w : worst), null)
  const balance = details.map(line => BALANCE_LINE.exec(line)).find(Boolean)
  const left = limiting ? Math.max(0, Math.round(100 - limiting.used_percent)) : null
  const text = left !== null
    ? `${name} · ${left}% left`
    : balance ? `${name} · $${balance[1]} left`
      : `${name} · quota unavailable`
  return {
    text,
    title: [
      name + (data.plan ? ` (${data.plan})` : ''),
      ...lines,
      ...details,
      data.checked_at ? `Checked ${new Date(data.checked_at).toLocaleTimeString()}` : '',
      'Click to refresh',
    ].filter(Boolean).join('\n'),
    low: left !== null && left <= 15,
  }
}

// The current gateway owns the session and its credentials. Its public RPC
// returns the provider's /usage block; the legacy REST plugin cannot inspect
// a session in a different process. Keep REST for older Hermes and unsupported
// providers, without ever borrowing another account's allowance.
export function describeGatewayQuota(result) {
  const lines = (Array.isArray(result?.lines) ? result.lines : []).filter(line => typeof line === 'string')
  const provider = lines.map(line => /^Provider:\s+(\S+)/.exec(line)?.[1]).find(Boolean)
  const windows = lines.flatMap(line => {
    const m = /^(.+?):\s+(\d{1,3})% remaining \(\d{1,3}% used\)(?:\s+•\s+.*)?$/.exec(line)
    if (!m || Number(m[2]) > 100) return []
    return [{ left: Number(m[2]) }]
  })
  const limiting = windows.reduce((worst, w) => (!worst || w.left < worst.left ? w : worst), null)
  const nousLines = result?.nous_route && Array.isArray(result.nous_lines)
    ? result.nous_lines.filter(line => typeof line === 'string') : []
  const balance = [...lines, ...nousLines].map(line => BALANCE_LINE.exec(line)).find(Boolean)
  if (!limiting && !balance) return null
  const name = providerLabel(provider || (result?.nous_route ? 'nous' : ''))
  return {
    text: limiting ? `${name} · ${limiting.left}% left` : `${name} · $${balance[1]} left`,
    title: [...lines, ...nousLines, 'Click to refresh'].join('\n'),
    low: limiting !== null && limiting.left <= 15,
  }
}

export async function fetchQuotaView(ctx, sessionId, profile) {
  if (typeof host.request === 'function') {
    try {
      const params = { session_id: sessionId, ...(profile ? { profile } : {}) }
      const view = describeGatewayQuota(await host.request('session.account_usage', params, 25000))
      if (view) return view
    } catch {
      // Older gateways do not expose this method.
    }
  }
  return describeQuota(await ctx.rest(`/quota?session_id=${encodeURIComponent(sessionId)}`, { timeoutMs: 25000 }))
}

function QuotaChip({ ctx }) {
  const sessionId = useValue(host.state.focusedSessionId)
  const profile = useValue(host.state.focusedSessionProfile)
  const model = useValue(host.state.model)
  const gateway = useValue(host.state.gateway)

  // A provider switch or a resumed chat changes the account under the chip.
  useEffect(() => host.onEvent('session.info', () => {
    void queryClient.invalidateQueries({ queryKey: ['provider-quota', profile, sessionId] })
  }), [profile, sessionId])

  const query = useQuery({
    queryKey: ['provider-quota', profile, sessionId, model, gateway, 'statusbar-v1'],
    queryFn: () => fetchQuotaView(ctx, sessionId, profile),
    enabled: Boolean(sessionId) && gateway === 'open',
    refetchInterval: 60000,
    staleTime: 45000,
    retry: false,
    refetchOnWindowFocus: true,
  })

  if (!sessionId) return null
  const offline = gateway !== 'open'
  const view = query.isError || offline
    ? {
      text: 'Quota unavailable',
      title: offline
        ? 'Gateway disconnected.'
        : 'Quota backend unavailable. If just installed, restart Hermes once to activate it.',
      low: false,
    }
    : query.data
      ? query.data
      : { text: 'Quota…', title: 'Reading provider allowance (no model requests).', low: false }

  return jsx('button', {
    type: 'button',
    'data-provider-quota': 'true',
    'aria-label': view.text,
    title: view.title,
    disabled: query.isFetching || offline,
    onClick: () => void query.refetch(),
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      whiteSpace: 'nowrap',
      flexShrink: 0,
      border: 'none',
      background: 'var(--ui-fill-secondary, transparent)',
      font: 'inherit',
      lineHeight: '1.2',
      padding: '2px 6px',
      borderRadius: '5px',
      cursor: 'pointer',
      color: view.low ? 'var(--ui-accent)' : 'var(--ui-text-secondary)',
      opacity: query.isFetching && query.data ? 0.65 : 1,
    },
    children: view.text,
  })
}

export default {
  id: 'provider-quota',
  name: 'Provider Quota',
  register(ctx) {
    ctx.register({
      id: 'current-provider',
      area: STATUSBAR_AREAS.right,
      order: 90,
      render: () => jsx(QuotaChip, { ctx }),
    })
  },
}
