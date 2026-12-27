"use client"

import { useMemo, useState, type ReactNode } from "react"
import { Check, ChevronsUpDown, Loader2, RefreshCw, Search } from "lucide-react"

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

export interface SearchableSelectOption {
  value: string
  label: string
  /** Optional extra text matched by search (e.g. category, language, status). */
  searchText?: string
  disabled?: boolean
  /** Rendered inside the dropdown list row. */
  render?: ReactNode
}

export interface SearchableSelectProps {
  value: string
  onChange: (value: string) => void
  options: SearchableSelectOption[]
  placeholder?: string
  searchPlaceholder?: string
  loading?: boolean
  loadingLabel?: string
  error?: string | null
  onRetry?: () => void
  emptyContent?: ReactNode
  disabled?: boolean
  /** Label shown on the trigger when `value` is set (overrides matching option label). */
  selectedLabel?: ReactNode
  /** Optional header action row inside the popover (e.g. Refresh + Last updated). */
  headerAction?: ReactNode
  /** Optional footer action (e.g. "+ Create Form" link). */
  footer?: ReactNode
  onOpenChange?: (open: boolean) => void
  className?: string
  /** Align popover width/position. */
  contentClassName?: string
}

/**
 * Portal-rendered searchable select built on the app's existing base-ui
 * Popover (`PopoverContent` mounts in a portal at z-50, so dropdown menus
 * are never clipped by Sheet/SidePanel overflow containers).
 */
export function SearchableSelect({
  value,
  onChange,
  options,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  loading = false,
  loadingLabel = "Loading…",
  error = null,
  onRetry,
  emptyContent,
  disabled = false,
  selectedLabel,
  headerAction,
  footer,
  onOpenChange,
  className,
  contentClassName,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) setQuery("")
    onOpenChange?.(next)
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.searchText ?? "").toLowerCase().includes(q),
    )
  }, [options, query])

  const activeOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  )

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        disabled={disabled}
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-md border border-border bg-muted px-2.5 py-1.5 text-left text-sm text-foreground transition-colors",
          "hover:border-primary/50 focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-60",
          className,
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate", !value && "text-muted-foreground")}>
          {selectedLabel ?? activeOption?.label ?? placeholder}
        </span>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        className={cn("w-[var(--anchor-width)] min-w-64 max-w-[92vw] gap-1.5 p-2", contentClassName)}
      >
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={searchPlaceholder}
            autoFocus
            className="h-8 bg-background pl-7 text-xs"
          />
        </div>

        {headerAction && (
          <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
            {headerAction}
          </div>
        )}

        <div className="max-h-60 overflow-y-auto">
          {loading ? (
            <div className="space-y-1.5 p-1">
              <div className="flex items-center gap-2 px-2 py-1 text-[11px] text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>{loadingLabel}</span>
              </div>
              <div className="h-8 animate-pulse rounded-md bg-muted" />
              <div className="h-8 animate-pulse rounded-md bg-muted" />
              <div className="h-8 animate-pulse rounded-md bg-muted" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-center gap-2 px-2 py-4 text-center">
              <p className="text-xs text-red-500">{error}</p>
              {onRetry && (
                <Button type="button" variant="outline" size="sm" onClick={onRetry} className="h-7 gap-1 text-xs">
                  <RefreshCw className="h-3 w-3" />
                  Retry
                </Button>
              )}
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-2 py-4 text-center text-xs text-muted-foreground">
              {query.trim() ? "No matching items found." : emptyContent ?? "No options found."}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filtered.map((opt) => {
                const isSelected = opt.value === value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={opt.disabled}
                    onClick={() => {
                      if (opt.disabled) return
                      onChange(opt.value)
                      handleOpenChange(false)
                    }}
                    className={cn(
                      "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                      opt.disabled
                        ? "cursor-not-allowed opacity-60"
                        : "hover:bg-accent hover:text-accent-foreground",
                      isSelected && "bg-primary/10 text-foreground",
                    )}
                  >
                    <Check
                      className={cn(
                        "mt-0.5 h-3.5 w-3.5 shrink-0 text-primary",
                        isSelected ? "opacity-100" : "opacity-0",
                      )}
                    />
                    <div className="min-w-0 flex-1">
                      {opt.render ?? <span className="block truncate">{opt.label}</span>}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {footer && (
          <div className="border-t border-border pt-1.5">
            {footer}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
