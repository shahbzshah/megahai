import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { Sparkles, X } from 'lucide-react'
import { apiFetch } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

export type DiscoveryCategory = 'coding' | 'chat' | 'video' | 'image' | 'audio' | 'transcription' | 'embedding'

export interface DiscoveryNotification {
  id: number
  platform: string
  modelId: string
  category: DiscoveryCategory
  source: string
  discoveredAt: string
}

const CATEGORY_ORDER: DiscoveryCategory[] = ['coding', 'chat', 'video', 'image', 'audio', 'transcription', 'embedding']

const NO_NOTIFICATIONS: DiscoveryNotification[] = []

/**
 * "New models" banner for daily provider discovery. Shows once per batch of
 * newly registered models, grouped by category, until the operator views or
 * dismisses it — the server marks the rows read, so a refresh never re-pops
 * it. Same calm status-block shape as the paused-keys banner.
 */
export function NewModelsBanner() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const { data } = useQuery<{ notifications: DiscoveryNotification[] }>({
    queryKey: ['discovery', 'notifications'],
    queryFn: () => apiFetch('/api/discovery/notifications'),
    refetchInterval: 60_000,
  })
  const notifications = data?.notifications ?? NO_NOTIFICATIONS

  const markRead = useMutation({
    mutationFn: () => apiFetch('/api/discovery/notifications/read', { method: 'POST', body: JSON.stringify({}) }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['discovery', 'notifications'] }),
  })

  const grouped = useMemo(() => {
    const map = new Map<DiscoveryCategory, DiscoveryNotification[]>()
    for (const n of notifications) {
      const list = map.get(n.category) ?? []
      list.push(n)
      map.set(n.category, list)
    }
    return CATEGORY_ORDER.filter(c => map.has(c)).map(c => ({ category: c, items: map.get(c)! }))
  }, [notifications])

  if (notifications.length === 0) return null

  const headline = notifications.length === 1
    ? t('discovery.newModelsOne')
    : t('discovery.newModelsMany', { count: notifications.length })
  const summary = grouped
    .map(g => t(`discovery.categoryCount.${g.category}`, { count: g.items.length }))
    .join(' · ')

  return (
    <section
      role="status"
      data-testid="new-models-banner"
      className="rounded-2xl bg-emerald-500/10 text-foreground dark:bg-emerald-400/12 px-4 py-3.5 sm:px-5 sm:py-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300">
            <Sparkles className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 space-y-1.5">
            <p className="text-sm font-medium leading-snug text-foreground">{headline}</p>
            <p className="text-sm leading-snug text-muted-foreground">{summary}</p>
            <div className="space-y-0.5">
              {grouped.map(g => (
                <p key={g.category} className="truncate text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{t(`discovery.category.${g.category}`)}:</span>{' '}
                  {g.items.slice(0, 3).map(i => `${i.platform}/${i.modelId}`).join(', ')}
                  {g.items.length > 3 ? ` ${t('discovery.andMore', { count: g.items.length - 3 })}` : ''}
                </p>
              ))}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            onClick={() => {
              markRead.mutate()
              navigate('/models/chat')
            }}
          >
            {t('discovery.viewModels')}
          </Button>
          <button
            type="button"
            aria-label={t('common.dismiss')}
            onClick={() => markRead.mutate()}
            className="rounded-md p-1.5 text-muted-foreground/60 transition-colors hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
    </section>
  )
}
