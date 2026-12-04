import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useSyncExternalStore,
  type KeyboardEvent,
  type ClipboardEvent,
  type DragEvent,
} from 'react'
import {
  ArrowUpIcon,
  ArrowsLeftRightIcon,
  ArrowsOutIcon,
  PlusIcon,
  CaretDownIcon,
  SquareIcon,
  XIcon,
  CircleNotchIcon,
  HandIcon,
  LightningIcon,
  ListChecksIcon,
  PencilSimpleIcon,
  SparkleIcon,
  CheckIcon,
} from '@phosphor-icons/react'
import { createPortal } from 'react-dom'
import { cn } from '../../lib/utils'
import type { ProviderId, SessionConfigOption } from '@agentpack/contract'
import { ImageViewer } from '../parts/GeneratedImagePart'
import { SearchableMenu, type SearchableMenuSection } from '../ui/SearchableMenu'
import { Tooltip } from '../ui/Tooltip'
import {
  chatInputShell,
  chatComposerTextarea,
  composerChip,
  composerFrame,
  btnSend,
  COMPOSER_TEXTAREA_MAX_PX,
} from './chatComposerStyles'
import {
  ACCEPTED_IMAGE_TYPES,
  MAX_IMAGE_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  type ArtifactSource,
  type DraftImageAttachment,
  type KeptImage,
  type UploadedImageAttachment,
} from '../../lib/attachments'
import { useArtifactPreviews } from '../../lib/artifact-preview'
import { useComposerDraftStore, type ImageTarget } from './composerDraftStore'
import { DraftSyncIndicator } from './DraftSyncIndicator'
import type { SessionConfigValue } from './modelConfig'
import { ModelSettingsControl, type EffortControl } from './ModelSettingsTiles'
import { ContextMeter, type ComposerUsage } from './ContextMeter'
import { SlashCommandPopup } from './SlashCommandPopup'
import {
  applySlashCommand,
  matchSlashCommands,
  slashQueryFromText,
  type SlashCommandItem,
} from './slashCommands'
import { ProviderModelPicker, type ProviderModelGroup } from './ProviderModelPicker'
import {
  CommandMenu,
  CommandMenuEmpty,
  CommandMenuInput,
  CommandMenuItem,
  CommandMenuList,
  CommandMenuShortcut,
  type CommandMenuItemData,
} from '../fluid/ui/command-menu'
import { useHoldFocus } from '../command/pickerRegistry'
import { usePortaledMenu } from '../ui/usePortaledMenu'
import type { FollowUpAction } from './enterWhileRunning'

export type { ProviderModelGroup }

/** Lets another surface borrow the composer as its text field. */
export interface ComposerTextOverride {
  value: string
  onChange: (next: string) => void
  placeholder: string
  /** Runs on Enter and on the send button. */
  onSubmit: () => void
  /** Gates the send button the way non-empty text normally does. */
  canSubmit: boolean
  /** Typing is meaningless on a slide with no free-text field (the review). */
  readOnly?: boolean
}

/** Matches the `prefers-reduced-motion` guard globals.css applies to chat animations. */
function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

const NARROW_QUERY = '(max-width: 639px)'

function subscribeNarrow(onChange: () => void) {
  const query = window.matchMedia?.(NARROW_QUERY)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

/** A phone-width window, where the composer's long placeholder would wrap. */
function useNarrowScreen() {
  return useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia?.(NARROW_QUERY).matches ?? false,
    () => false,
  )
}

/** Each access level's glyph. Full access is the only one tinted: it is
 * the one that runs everything without asking, and should read so. */
const ACCESS_ICONS: Record<string, { Icon: typeof LightningIcon; tint?: string }> = {
  'full-access': { Icon: LightningIcon, tint: 'text-amber-500' },
  auto: { Icon: SparkleIcon },
  'accept-edits': { Icon: PencilSimpleIcon },
  supervised: { Icon: HandIcon },
  plan: { Icon: ListChecksIcon },
}

function AccessGlyph({ modeId, size = 13 }: { modeId: string; size?: number }) {
  const glyph = ACCESS_ICONS[modeId]
  if (!glyph) return null
  const { Icon, tint } = glyph
  return (
    <Icon
      size={size}
      weight={modeId === 'full-access' ? 'fill' : 'regular'}
      className={cn('shrink-0', tint ?? 'text-[var(--basis-text-muted)]')}
      aria-hidden
    />
  )
}

type ModeChoice = { id: string; name: string; description?: string; disabledReason?: string }

/**
 * The composer's mode control: how much the agent may do without asking (the
 * shared access levels, the same four on every provider), and, beside it,
 * Plan as its own toggle where the provider has one. Picking a level while
 * planning leaves plan for that level; toggling Plan off goes back to the
 * level it left.
 */
function AccessControl({
  options,
  currentModeId,
  onChange,
  disabled,
}: {
  options: ModeChoice[]
  currentModeId: string
  onChange: (id: string) => void
  disabled?: boolean
}) {
  const plan = options.find((option) => option.id === 'plan')
  const levels = useMemo(() => options.filter((option) => option.id !== 'plan'), [options])
  const isPlan = currentModeId === 'plan'
  // The level plan returns to: the last one in force here, else the first.
  const lastLevel = useRef<string | undefined>(undefined)
  if (!isPlan && levels.some((level) => level.id === currentModeId))
    lastLevel.current = currentModeId
  const level =
    levels.find((option) => option.id === (isPlan ? lastLevel.current : currentModeId)) ?? levels[0]

  return (
    <>
      {level && (
        <AccessMenu
          levels={levels}
          level={level}
          isPlan={isPlan}
          disabled={disabled}
          onChange={onChange}
        />
      )}
      {plan && (
        <Tooltip
          content={plan.disabledReason ?? plan.description ?? 'Plan before changing anything'}
        >
          <button
            type="button"
            aria-pressed={isPlan}
            disabled={disabled || (!!plan.disabledReason && !isPlan)}
            onClick={() => onChange(isPlan ? (level?.id ?? '') : 'plan')}
            className={cn(
              composerChip,
              'gap-1 bg-transparent',
              isPlan &&
                'bg-active text-[var(--basis-text-strong)] ring-1 ring-inset ring-[var(--basis-border)]',
            )}
          >
            <ListChecksIcon size={12} weight={isPlan ? 'bold' : 'regular'} className="shrink-0" />
            <span>Plan</span>
          </button>
        </Tooltip>
      )}
    </>
  )
}

const ACCESS_MENU_WIDTH = 350

/** The access level picker, in the same panel as the model, project and
 * environment pickers: a search field over one row per level. */
function AccessMenu({
  levels,
  level,
  isPlan,
  disabled,
  onChange,
}: {
  levels: ModeChoice[]
  level: ModeChoice
  isPlan: boolean
  disabled?: boolean
  onChange: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const { open, toggle, close, menuCoords, wrapRef, triggerRef, menuRef } = usePortaledMenu({
    placement: 'above',
    minWidth: ACCESS_MENU_WIDTH,
  })
  const items = useMemo<CommandMenuItemData[]>(
    () =>
      levels.map((option) => {
        const description = option.disabledReason ?? option.description
        return {
          value: option.id,
          label: option.name,
          ...(description ? { description } : {}),
          ...(option.disabledReason ? { disabled: true } : {}),
        }
      }),
    [levels],
  )

  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  const searchRef = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (open && menuCoords) searchRef.current?.focus()
  }, [open, menuCoords])

  const releaseFocus = useHoldFocus(open, menuRef, searchRef)

  const dismiss = useCallback(() => {
    releaseFocus()
    close()
    triggerRef.current?.focus()
  }, [releaseFocus, close, triggerRef])

  const pick = (id: string) => {
    releaseFocus()
    close()
    // While planning, picking the level it would return to still leaves plan.
    if (id !== level.id || isPlan) onChange(id)
  }

  const menu =
    open &&
    menuCoords &&
    createPortal(
      <div
        ref={menuRef}
        role="dialog"
        aria-label="Choose access"
        className="fixed z-[200] flex max-h-[min(400px,60vh)] flex-col overflow-hidden rounded-float bg-float text-left shadow-float"
        style={{ left: menuCoords.left, bottom: menuCoords.bottom, width: menuCoords.width }}
      >
        <CommandMenu
          items={items}
          query={query}
          onQueryChange={setQuery}
          onSelect={(item) => pick(item.value)}
          defaultHighlight={level.id}
        >
          <CommandMenuInput
            ref={searchRef}
            placeholder="Search access…"
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              event.preventDefault()
              dismiss()
            }}
          />
          <CommandMenuList
            className="gap-0 px-1.5 pb-1.5 pt-0.5"
            renderItem={(item) => (
              <AccessRow item={item} current={!isPlan && item.value === level.id} />
            )}
          >
            <CommandMenuEmpty>No access levels match</CommandMenuEmpty>
          </CommandMenuList>
        </CommandMenu>
      </div>,
      document.body,
    )

  return (
    <div ref={wrapRef} className="relative inline-flex min-w-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Access: ${level.name}. Choose access`}
        title={level.description}
        className={cn(
          composerChip,
          'max-w-[220px] gap-1.5 bg-transparent max-sm:max-w-[8.5rem]',
          open && 'bg-active text-[var(--basis-text-strong)]',
          isPlan && 'opacity-60',
        )}
      >
        <AccessGlyph modeId={level.id} size={12} />
        <span className="truncate">{level.name}</span>
        <CaretDownIcon
          size={9}
          weight="light"
          className="shrink-0 text-[var(--basis-text-faint)]"
        />
      </button>
      {menu}
    </div>
  )
}

/** One access level, laid out as the model picker's rows are. */
function AccessRow({ item, current }: { item: CommandMenuItemData; current: boolean }) {
  return (
    <CommandMenuItem
      value={item.value}
      className="h-auto min-h-9 gap-2.5 px-2.5 py-1.5 text-[13px] text-foreground"
    >
      <span className="flex w-3.5 shrink-0 justify-center">
        <AccessGlyph modeId={item.value} size={14} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate leading-[18px]">{item.label}</span>
        {item.description && (
          <span className="truncate text-[11.5px] leading-4 text-muted-foreground/70">
            {item.description}
          </span>
        )}
      </span>
      <span className="flex w-3.5 shrink-0 justify-center">
        {current && <CheckIcon aria-label="Current access" size={14} className="text-foreground" />}
      </span>
    </CommandMenuItem>
  )
}

type ComposerDraft = { text: string; attachments: DraftImageAttachment[] }

const NO_ATTACHMENTS: DraftImageAttachment[] = []
const NO_IMAGE_IDS: readonly string[] = []

/**
 * The draft's images with the uploads still on their way, each where it was
 * attached. An image with no slot (attached elsewhere, or before this
 * composer) keeps its place ahead of this composer's.
 */
function inSlotOrder<T extends { id: string }>(
  kept: readonly T[],
  uploading: readonly T[],
  slots: ReadonlyMap<string, number>,
): T[] {
  const slotOf = (item: T) => slots.get(item.id) ?? -1
  const waiting = [...uploading].sort((a, b) => slotOf(a) - slotOf(b))
  const merged: T[] = []
  for (const item of kept) {
    while (waiting.length > 0 && slotOf(waiting[0]!) < slotOf(item)) merged.push(waiting.shift()!)
    merged.push(item)
  }
  return [...merged, ...waiting]
}

/** Where an image in slot `slot` goes among a draft's images, by their slots. */
function slotIndex(images: readonly string[], slot: number, slots: ReadonlyMap<string, number>) {
  const after = images.findIndex((id) => (slots.get(id) ?? -1) > slot)
  return after === -1 ? images.length : after
}

/**
 * Fades the toolbar's edge on the side with more chips to scroll to. On a
 * phone the chips outgrow the row; without the fade the last one is just cut
 * off at the send button, with nothing to say the row scrolls. Written
 * straight to the element's style, so scrolling never renders the composer.
 */
function useScrollEdgeFade() {
  const ref = useRef<HTMLDivElement>(null)
  const update = useCallback(() => {
    const el = ref.current
    if (!el) return
    const room = el.scrollWidth - el.clientWidth
    const start = room > 1 && el.scrollLeft > 1
    const end = room > 1 && el.scrollLeft < room - 1
    el.style.maskImage =
      start || end
        ? `linear-gradient(to right, ${start ? 'transparent, #000 20px' : '#000'}, ${end ? '#000 calc(100% - 20px), transparent' : '#000'})`
        : ''
  }, [])
  // Set up once: the composer renders on every keystroke, and nothing here
  // needs to run then. The observer follows the chips as they come and go.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    update()
    el.addEventListener('scroll', update, { passive: true })
    if (typeof ResizeObserver === 'undefined') return () => el.removeEventListener('scroll', update)
    // The row, and each chip: a label that changes length changes the overflow.
    const resize = new ResizeObserver(update)
    const observeAll = () => {
      resize.disconnect()
      resize.observe(el)
      for (const child of el.children) resize.observe(child)
    }
    observeAll()
    const chips = new MutationObserver(observeAll)
    chips.observe(el, { childList: true })
    return () => {
      el.removeEventListener('scroll', update)
      resize.disconnect()
      chips.disconnect()
    }
  }, [update])
  return ref
}

/** An image as the composer shows it, whichever way the draft holds it. */
export type ComposerImage = {
  id: string
  name: string
  /** Absent while a kept image's bytes load, or when they cannot be read. */
  url?: string
  /** On its way to the environment; the draft names it once it lands. */
  uploading?: boolean
  failed?: boolean
}

/** The draft's images as thumbnails: each opens large, and each can be taken out. */
export function ComposerImageStrip({
  images,
  className,
  onView,
  onRemove,
}: {
  images: readonly ComposerImage[]
  className?: string
  onView: (id: string) => void
  onRemove: (id: string) => void
}) {
  if (images.length === 0) return null
  return (
    <div className={cn('flex gap-2 overflow-x-auto scrollbar-hide', className)}>
      {images.map((image) => (
        <div
          key={image.id}
          aria-busy={image.uploading || undefined}
          className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-[var(--basis-border)] bg-[var(--basis-surface)] shadow-sm"
        >
          <button
            type="button"
            disabled={!image.url}
            onClick={() => onView(image.id)}
            aria-label={
              image.failed ? `${image.name} could not be loaded` : `Preview ${image.name}`
            }
            className="block h-full w-full cursor-zoom-in disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--basis-text-muted)]"
          >
            {image.url ? (
              <img
                src={image.url}
                alt={image.name}
                className={cn(
                  'h-full w-full object-cover transition-[transform,opacity] duration-200 group-hover:scale-[1.03]',
                  image.uploading && 'opacity-60',
                )}
              />
            ) : (
              // Read back from the environment, or not there to read.
              <span
                className={cn(
                  'flex h-full w-full items-center justify-center text-[10px] text-[var(--basis-text-muted)]',
                  !image.failed && 'animate-pulse bg-[var(--basis-border)]',
                )}
              >
                {image.failed ? 'Unavailable' : null}
              </span>
            )}
            {image.uploading ? (
              <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-white">
                <CircleNotchIcon className="h-4 w-4 animate-spin drop-shadow" />
              </span>
            ) : image.url ? (
              <span className="pointer-events-none absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded border border-white/15 bg-black/55 text-white/75 opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                <ArrowsOutIcon className="h-2.5 w-2.5" />
              </span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => onRemove(image.id)}
            className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white opacity-90 shadow-sm transition hover:bg-black group-hover:opacity-100"
            aria-label={`Remove ${image.name}`}
          >
            <XIcon size={11} />
          </button>
        </div>
      ))}
    </div>
  )
}

/** What the composer takes: its draft, the controls around it, and what
 * sending does. */
export interface MessageInputViewProps {
  disabled: boolean
  pendingDraftSessionStart: boolean
  activeWorkspacePath: string | null
  activeSessionId: string | null
  isSessionDraftOpen: boolean
  providerReady: boolean
  currentProviderId: ProviderId
  providerModelGroups: ProviderModelGroup[]
  currentModelId: string
  configOptions: SessionConfigOption[]
  modeOptions: Array<{ id: string; name: string; description?: string; disabledReason?: string }>
  /** Reasoning-effort levels the selected model accepts, cheapest first. Empty
   * hides the pill entirely — a model with no effort control must not show
   * one, and which levels exist is per-model, not per-provider. */
  effortLevels: string[]
  /** The effort control as the provider lists it, with its own labels. Takes
   * over from `effortLevels` when given: OpenCode and Cursor name their
   * levels ("Extra-high"), and only Claude's come as bare ids. */
  effortOptions?: Array<{ id: string; name: string; description?: string }>
  /** The setting the pill writes: `effort` for Claude and OpenCode, and
   * whichever of `effort`/`reasoning`/`reasoning_effort` a Cursor model uses. */
  effortConfigId?: string
  currentEffort: string
  currentModeId: string
  canChangeSettings: boolean
  canChangeProvider: boolean
  showModeControl: boolean
  showModelControl: boolean
  isStreaming: boolean
  /**
   * The chat is busy (a turn runs, or queued messages are running): a message
   * sent now waits or joins the turn. `enter` is what Enter and the send
   * button do; `alternate` is the other, on Mod+Enter and the send button's
   * menu, or null when the turn cannot take a message. Absent, a send is a send.
   */
  whileBusy?: { enter: FollowUpAction; alternate: FollowUpAction | null }
  isAwaitingPlanReview?: boolean
  /** Takes the composer over as some other feature's text field — today, the
   * free-text answer of a pending question. The draft is owned by the caller,
   * Enter runs `onSubmit` instead of sending, and nothing reaches `onSend`. */
  textOverride?: ComposerTextOverride
  /** Flatten top radius/border so an attached strip (todos) can sit flush above. */
  attachedTop?: boolean
  draftKey: string
  imageUploadEnabled: boolean
  imageSupportMessage: string | null
  /** Last failure from changing the model, mode or a setting. */
  settingsError?: string | null
  /** The newest turn ran on another model than the one picked (the
   * provider rerouted it): shown beside the picker, which keeps the pick. */
  modelReroute?: { to: string; detail?: string } | null
  /** Why this draft cannot be sent as it stands (its provider or project is
   * unavailable). Send is held, and the reason shown, until it clears. */
  sendBlockedReason?: string | null
  /** Says whose failure this is, on a host with more than one environment to mean. */
  nameFailure?: (message: string) => string
  slashCommands?: SlashCommandItem[]
  usage?: ComposerUsage | null
  onModeChange: (id: string) => void
  onProviderModelChange: (providerId: ProviderId, modelId: string) => void
  onConfigOptionChange: (configId: string, value: SessionConfigValue) => void
  /**
   * `attachments` are images still to upload; `kept` are images the draft
   * already holds on the environment, uploaded when they were attached.
   */
  onSend: (
    text: string,
    attachments: DraftImageAttachment[],
    kept?: KeptImage[],
    /** While the chat is busy: what to do with the message instead of sending it. */
    action?: FollowUpAction,
  ) => Promise<void>
  onAbort: () => void
  /**
   * Store one image now, for the open draft. Given, and where the draft store
   * keeps images, an image is uploaded when attached and kept with the draft,
   * so it survives a reload and shows on every device; otherwise images wait
   * here and upload when sent.
   */
  uploadImage?: (image: DraftImageAttachment) => Promise<UploadedImageAttachment>
}

/**
 * The composer's workings without its markup: the draft's text and images
 * (each image uploaded and kept with the draft as it is attached), paste and
 * drop, slash commands, and the send that clears the box and puts it all back
 * if the send fails. `MessageInputView` lays it out as the chat composer; the
 * quick New agent palette lays the same draft out as its own form.
 */
export function useMessageInputController({
  disabled,
  pendingDraftSessionStart,
  activeWorkspacePath,
  activeSessionId,
  isSessionDraftOpen,
  providerReady,
  currentProviderId,
  providerModelGroups,
  currentModeId,
  effortLevels,
  effortOptions,
  effortConfigId = 'effort',
  currentEffort,
  isAwaitingPlanReview = false,
  whileBusy,
  textOverride,
  draftKey,
  imageUploadEnabled,
  imageSupportMessage,
  sendBlockedReason = null,
  nameFailure,
  slashCommands = [],
  onConfigOptionChange,
  onSend,
  uploadImage,
}: MessageInputViewProps) {
  // Text lives in the host's draft store, which reads synchronously, so a
  // restored draft is on screen at first paint — no frame of empty box.
  const draftStore = useComposerDraftStore()
  const readText = useCallback(() => draftStore.getText(draftKey), [draftKey, draftStore])
  const storedText = useSyncExternalStore(draftStore.subscribe, readText, readText)
  // Where the store keeps images, an image is uploaded as it is attached and
  // the draft names it from then on: it is on every device and survives a
  // reload. Here, then, are only the images still uploading. Elsewhere the
  // `File`s wait here, with `blob:` previews, and upload when sent.
  const keepsImages =
    !!uploadImage &&
    !!draftStore.getImages &&
    !!draftStore.setImages &&
    !!draftStore.keepsImages?.(draftKey)
  const readImages = useCallback(
    () => (keepsImages ? draftStore.getImages!(draftKey) : NO_IMAGE_IDS),
    [draftKey, draftStore, keepsImages],
  )
  const storedImages = useSyncExternalStore(draftStore.subscribe, readImages, readImages)
  const [attachmentsByKey, setAttachmentsByKey] = useState<Record<string, DraftImageAttachment[]>>(
    {},
  )
  // This composer's own previews of images it uploaded, so they need not be
  // read back. Released once they are sent, or when it unmounts.
  const keptPreviewsRef = useRef(new Map<string, { url: string; name: string }>())
  // Each image takes its place in the draft when attached, not when its
  // upload finishes: uploads started together land in any order. Slots
  // count up, by upload (pending id) and, once landed, by artifact id.
  const nextSlotRef = useRef(0)
  const slotsRef = useRef(new Map<string, number>())
  // The hold each upload keeps on its draft, by pending id: let go when the
  // upload settles or the image is taken out, whichever comes first.
  const holdsRef = useRef(new Map<string, () => void>())
  const releaseHold = (attachmentId: string) => {
    const release = holdsRef.current.get(attachmentId)
    holdsRef.current.delete(attachmentId)
    release?.()
  }
  // The draft key on screen; null once unmounted.
  const draftKeyRef = useRef<string | null>(draftKey)
  draftKeyRef.current = draftKey
  const [sending, setSending] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [viewingAttachment, setViewingAttachment] = useState<number | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashActiveIndex, setSlashActiveIndex] = useState(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lastHeightRef = useRef<number | null>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const toolbarRef = useScrollEdgeFade()
  const attachmentsRef = useRef(attachmentsByKey)
  const draft: ComposerDraft = {
    text: storedText,
    attachments: attachmentsByKey[draftKey] ?? NO_ATTACHMENTS,
  }
  // While borrowed, the visible text belongs to the caller — the session draft
  // underneath is left untouched so it comes back intact afterwards.
  const text = textOverride ? textOverride.value : draft.text
  const attachments = draft.attachments
  // A kept image another device attached, or one from before a reload, is
  // read back from the environment; one uploaded here shows its own preview.
  const keptPreviews = keptPreviewsRef.current
  const remoteSources = useMemo(
    () =>
      storedImages.flatMap((artifactId): ArtifactSource[] => {
        if (keptPreviews.has(artifactId)) return []
        const source = draftStore.imageSource?.(draftKey, artifactId)
        return source ? [source] : []
      }),
    [draftKey, draftStore, keptPreviews, storedImages],
  )
  const remotePreviews = useArtifactPreviews(remoteSources)
  const images: ComposerImage[] = keepsImages
    ? inSlotOrder<ComposerImage>(
        storedImages.map((artifactId, index) => {
          const local = keptPreviews.get(artifactId)
          const remote = remotePreviews[remoteSources.findIndex((s) => s.artifactId === artifactId)]
          return {
            id: artifactId,
            name: local?.name ?? `Image ${index + 1}`,
            url: local?.url ?? remote?.url,
            failed: !local && remote?.failed === true,
          }
        }),
        attachments.map((attachment) => ({
          id: attachment.id,
          name: attachment.file.name,
          url: attachment.previewUrl,
          uploading: true,
        })),
        slotsRef.current,
      )
    : attachments.map((attachment) => ({
        id: attachment.id,
        name: attachment.file.name,
        url: attachment.previewUrl,
      }))
  const uploadingImages = keepsImages && attachments.length > 0
  // A preview belongs to the list it was opened on: once a send clears it or
  // another draft swaps it in, an index left behind would reopen the viewer on
  // whatever image lands there next. Compared by ids, not identity: a draft
  // with no entry yields a fresh empty array on every render.
  const attachmentIds = images.map((image) => image.id).join('\n')
  const [previewedIds, setPreviewedIds] = useState(attachmentIds)
  if (previewedIds !== attachmentIds) {
    setPreviewedIds(attachmentIds)
    setViewingAttachment(null)
  }

  useEffect(() => {
    attachmentsRef.current = attachmentsByKey
  }, [attachmentsByKey])

  useEffect(() => {
    const kept = keptPreviewsRef.current
    return () => {
      for (const item of Object.values(attachmentsRef.current)) {
        for (const attachment of item) URL.revokeObjectURL(attachment.previewUrl)
      }
      for (const { url } of kept.values()) URL.revokeObjectURL(url)
      // Uploads still landing find no composer on screen.
      draftKeyRef.current = null
    }
  }, [])

  // A borrowed composer never writes a draft — its text belongs to the caller
  // — so nothing here can leak a question answer into a session draft.
  //
  // The store saves after a pause, which is what makes the exit paths
  // necessary: a quit, a hidden tab or leaving this draft landing between
  // keystrokes would otherwise wait out the pause. The cleanup flush also
  // covers the unmount when a subagent transcript replaces the composer.
  useEffect(() => {
    const flush = () => draftStore.flush()
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      flush()
    }
  }, [draftKey, draftStore])

  const updateDraft = useCallback(
    (
      update: (current: { text: string; attachments: DraftImageAttachment[] }) => {
        text: string
        attachments: DraftImageAttachment[]
      },
    ) => {
      const current: ComposerDraft = {
        text: draftStore.getText(draftKey),
        attachments: attachmentsRef.current[draftKey] ?? NO_ATTACHMENTS,
      }
      const next = update(current)
      if (next.attachments !== current.attachments) {
        // Kept current here as well, so two updates in one event both apply.
        attachmentsRef.current = { ...attachmentsRef.current, [draftKey]: next.attachments }
        setAttachmentsByKey(attachmentsRef.current)
      }
      if (next.text !== current.text) draftStore.setText(draftKey, next.text)
    },
    [draftKey, draftStore],
  )

  const slashQuery = useMemo(() => slashQueryFromText(text), [text])

  const slashMatches = useMemo(
    () => (slashQuery === null ? [] : matchSlashCommands(slashCommands, slashQuery)),
    [slashCommands, slashQuery],
  )

  // A borrowed composer answers a question; `/commands` would go nowhere.
  const slashOpen =
    slashQuery !== null && !slashDismissed && slashMatches.length > 0 && !disabled && !textOverride

  useEffect(() => {
    setSlashActiveIndex(0)
  }, [slashQuery])

  // Leaving slash context re-arms the picker for the next `/`.
  useEffect(() => {
    if (slashQuery === null) setSlashDismissed(false)
  }, [slashQuery])

  const acceptSlashCommand = useCallback(
    (command: SlashCommandItem) => {
      updateDraft((current) => ({ ...current, text: applySlashCommand(command) }))
      setSlashDismissed(false)
      textareaRef.current?.focus()
    },
    [updateDraft],
  )

  const focusTextarea = useCallback(() => textareaRef.current?.focus(), [])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const previous = lastHeightRef.current
    // Measuring needs `auto`, which is not animatable — so the transition is
    // always off while measuring and re-armed only for the case worth easing.
    el.style.transition = 'none'
    el.style.height = 'auto'
    const next = Math.min(el.scrollHeight, COMPOSER_TEXTAREA_MAX_PX)
    // Growing must land instantly: a box lagging behind the caret while you
    // type reads worse than a hard jump. Only the collapse back to one line —
    // what a send does — gets eased, and only there do we pay for the reflow.
    if (previous !== null && next < previous && !prefersReducedMotion()) {
      el.style.height = `${previous}px`
      void el.offsetHeight
      el.style.transition = 'height 120ms ease-out'
    }
    el.style.height = `${next}px`
    lastHeightRef.current = next
  }, [text])

  useEffect(() => {
    const handler = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'l') {
        e.preventDefault()
        textareaRef.current?.focus()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const addFiles = useCallback(
    (files: File[]) => {
      // Paste and drop still reach a held (read-only) box; a launching draft
      // takes nothing more, or it would land in a draft the user has left.
      if (pendingDraftSessionStart) return
      if (!imageUploadEnabled) {
        setAttachmentError(imageSupportMessage ?? 'Image uploads are unavailable.')
        return
      }
      let error: string | null = null
      const added: DraftImageAttachment[] = []
      // Images the draft already keeps count towards the limit too.
      const kept = keepsImages ? draftStore.getImages!(draftKey).length : 0
      updateDraft((current) => {
        const next = [...current.attachments]
        for (const file of files) {
          if (kept + next.length >= MAX_IMAGE_ATTACHMENTS) {
            error = `You can attach up to ${MAX_IMAGE_ATTACHMENTS} images.`
            break
          }
          if (!(ACCEPTED_IMAGE_TYPES as readonly string[]).includes(file.type)) {
            error = `${file.name} is not a PNG, JPEG, or WebP image.`
            continue
          }
          if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
            error = `${file.name} must be smaller than 10 MB.`
            continue
          }
          const attachment = {
            id: crypto.randomUUID(),
            file,
            previewUrl: URL.createObjectURL(file),
          }
          next.push(attachment)
          added.push(attachment)
        }
        return { ...current, attachments: next }
      })
      // An image is the draft's first content as much as text is.
      if (attachmentsRef.current[draftKey]?.length) draftStore.claim?.(draftKey)
      setAttachmentError(error)
      if (!keepsImages) return
      // Tied to the draft as it is now: claimed above, so a first image's
      // draft is the page's.
      const target = draftStore.imageTarget?.(draftKey)
      for (const attachment of added) {
        slotsRef.current.set(attachment.id, (nextSlotRef.current += 1))
        // On its way, the image is content: erasing the text meanwhile does
        // not delete the draft it is for. Released once it has landed (or
        // not) or is taken out, so a draft left with nothing is deleted
        // then, as ever.
        const release = draftStore.holdImage?.(draftKey)
        if (release) holdsRef.current.set(attachment.id, release)
        void keepImage(draftKey, attachment, target).finally(() => releaseHold(attachment.id))
      }
    },
    // keepImage reads only refs and stable props.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      draftKey,
      draftStore,
      imageSupportMessage,
      imageUploadEnabled,
      keepsImages,
      pendingDraftSessionStart,
      updateDraft,
    ],
  )

  /** The images still uploading for a draft, which need not be the one on screen now. */
  const setUploading = (key: string, next: DraftImageAttachment[]) => {
    attachmentsRef.current = { ...attachmentsRef.current, [key]: next }
    setAttachmentsByKey(attachmentsRef.current)
  }

  /**
   * Upload an image just attached, then name it, in its slot, in the draft it
   * was attached to, wherever the user is by then. Only that draft: one that
   * was deleted, sent or set aside meanwhile is not brought back by it. An
   * image that lands nowhere (that, or removed while it uploaded) is left
   * for the environment to expire: no draft names it.
   */
  const keepImage = async (
    key: string,
    attachment: DraftImageAttachment,
    target: ImageTarget | undefined,
  ) => {
    const slot = slotsRef.current.get(attachment.id) ?? (nextSlotRef.current += 1)
    const stillWanted = () =>
      (attachmentsRef.current[key] ?? NO_ATTACHMENTS).some((each) => each.id === attachment.id)
    const settle = () => {
      slotsRef.current.delete(attachment.id)
      setUploading(
        key,
        (attachmentsRef.current[key] ?? NO_ATTACHMENTS).filter((each) => each.id !== attachment.id),
      )
    }
    const fail = (reason: string) => {
      settle()
      URL.revokeObjectURL(attachment.previewUrl)
      if (draftKeyRef.current === key) {
        setAttachmentError(`${attachment.file.name} was not attached. ${reason}`)
      }
    }
    let stored: UploadedImageAttachment
    try {
      stored = await uploadImage!(attachment)
    } catch (error) {
      if (stillWanted()) fail(error instanceof Error ? error.message : 'The upload failed.')
      return
    }
    if (!stillWanted()) {
      settle()
      URL.revokeObjectURL(attachment.previewUrl)
      return
    }
    if (target && draftStore.imageTargetLive && !draftStore.imageTargetLive(target)) {
      fail('Its draft was sent or deleted meanwhile.')
      return
    }
    // In its slot: uploads started together finish in any order.
    const images = draftStore.getImages!(key).filter((id) => id !== stored.id)
    const at = slotIndex(images, slot, slotsRef.current)
    slotsRef.current.set(stored.id, slot)
    // Its own preview first, so naming it never sends for the bytes; and
    // named before the upload is dropped from the list, so the image never
    // blinks out between the two.
    keptPreviewsRef.current.set(stored.id, {
      url: attachment.previewUrl,
      name: attachment.file.name,
    })
    if (!draftStore.setImages!(key, [...images.slice(0, at), stored.id, ...images.slice(at)])) {
      slotsRef.current.delete(stored.id)
      keptPreviewsRef.current.delete(stored.id)
      fail('Its draft is gone.')
      return
    }
    settle()
  }

  /** Let go of what this composer kept for images that are sent or removed. */
  const forgetSent = (artifactIds: readonly string[]) => {
    for (const artifactId of artifactIds) {
      slotsRef.current.delete(artifactId)
      const local = keptPreviewsRef.current.get(artifactId)
      if (!local) continue
      keptPreviewsRef.current.delete(artifactId)
      URL.revokeObjectURL(local.url)
    }
  }

  const removeAttachment = (id: string) => {
    if (keepsImages && storedImages.includes(id)) {
      // Unnamed, the environment lets it go: at once if the draft is
      // discarded, else when held images expire.
      draftStore.setImages!(
        draftKey,
        draftStore.getImages!(draftKey).filter((artifactId) => artifactId !== id),
      )
      forgetSent([id])
      setAttachmentError(null)
      return
    }
    updateDraft((current) => {
      const removed = current.attachments.find((attachment) => attachment.id === id)
      if (removed) URL.revokeObjectURL(removed.previewUrl)
      return {
        ...current,
        attachments: current.attachments.filter((attachment) => attachment.id !== id),
      }
    })
    // Taken out on its way: it no longer keeps the draft from being empty.
    releaseHold(id)
    setAttachmentError(null)
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith('image/'),
    )
    if (!files.length) return
    event.preventDefault()
    addFiles(files)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setIsDragging(false)
    addFiles(Array.from(event.dataTransfer.files))
  }

  /** Send what the box holds; while the chat is busy, `action` picks queue or steer over Enter's. */
  const send = async (action?: FollowUpAction) => {
    if (textOverride) {
      if (textOverride.canSubmit) textOverride.onSubmit()
      return
    }
    const trimmed = text.trim()
    if (
      (!trimmed && images.length === 0) ||
      disabled ||
      sending ||
      pendingDraftSessionStart ||
      sendBlockedReason ||
      // The draft names an image only once it has landed.
      uploadingImages
    )
      return
    if (isAwaitingPlanReview && images.length > 0) {
      setAttachmentError('Remove image attachments before requesting plan changes.')
      return
    }
    if (images.length && !imageUploadEnabled) {
      setAttachmentError(imageSupportMessage ?? 'The selected model cannot read images.')
      return
    }
    setSending(true)
    setAttachmentError(null)
    // Clear before awaiting, not after. The transcript pushes its optimistic
    // bubble synchronously, so holding the text here until the round trip
    // settles leaves the same message on screen twice — worst on a fresh
    // session, where the send waits on a provider handshake before the job is
    // even submitted. Restored verbatim if the send fails, so nothing is lost.
    const restore = draft
    const restoreImages = storedImages
    const kept: KeptImage[] = images
      .filter((image) => !image.uploading && restoreImages.includes(image.id))
      .map((image) => ({
        artifactId: image.id,
        name: image.name,
        ...(image.url ? { previewUrl: image.url } : {}),
      }))
    updateDraft(() => ({ text: '', attachments: NO_ATTACHMENTS }))
    if (restoreImages.length > 0) draftStore.setImages?.(draftKey, NO_IMAGE_IDS)
    const release = draftStore.beginSend?.(
      draftKey,
      restore.text,
      keepsImages ? restoreImages : undefined,
    )
    try {
      await onSend(
        trimmed,
        keepsImages ? NO_ATTACHMENTS : attachments,
        kept,
        whileBusy ? (action ?? whileBusy.enter) : undefined,
      )
      release?.()
      // Sent: the transcript reads them from the session now. A failed send
      // keeps them, for the draft it puts back.
      forgetSent(restoreImages)
    } catch (error) {
      release?.()
      // The composer stays live during an in-flight send, so anything typed
      // since must survive the rollback: the failed text goes back in front
      // of it rather than over it. Normally the box is still empty and this
      // restores the message verbatim.
      updateDraft((active) =>
        !active.text && active.attachments.length === 0
          ? restore
          : {
              text: active.text ? `${restore.text}\n${active.text}` : restore.text,
              attachments: [...restore.attachments, ...active.attachments],
            },
      )
      if (restoreImages.length > 0) {
        const active = draftStore.getImages?.(draftKey) ?? NO_IMAGE_IDS
        draftStore.setImages?.(draftKey, [
          ...restoreImages,
          ...active.filter((artifactId) => !restoreImages.includes(artifactId)),
        ])
      }
      const message = error instanceof Error ? error.message : 'Failed to send message'
      setAttachmentError(nameFailure ? nameFailure(message) : message)
    } finally {
      setSending(false)
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    // Must run before Enter-to-send, otherwise accepting a completion would
    // instead submit the half-typed `/name` as a literal prompt.
    if (slashOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashActiveIndex((index) => (index + 1) % slashMatches.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashActiveIndex((index) => (index - 1 + slashMatches.length) % slashMatches.length)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const command = slashMatches[slashActiveIndex]
        if (command) {
          e.preventDefault()
          acceptSlashCommand(command)
          return
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      // While the chat is busy, Mod+Enter does the other of queue and steer.
      const alternate = whileBusy && (e.metaKey || e.ctrlKey) ? whileBusy.alternate : null
      void send(alternate ?? undefined)
    }
  }

  const currentProviderName =
    providerModelGroups.find((group) => group.providerId === currentProviderId)?.providerName ??
    currentProviderId
  const hasContent = text.trim().length > 0 || images.length > 0
  // Only an image whose bytes are here can be opened large.
  const viewable = images.filter((image): image is ComposerImage & { url: string } => !!image.url)
  const narrow = useNarrowScreen()
  // On a phone the full hint runs to two lines; the box says just the ask.
  const askPlaceholder = narrow ? 'Ask anything…' : 'Ask anything, @ to mention, / for workflows'
  const placeholder = textOverride
    ? textOverride.placeholder
    : !activeWorkspacePath
      ? 'Select a workspace...'
      : // A launching draft keeps its placeholder; the pill above says what
        // is happening, so the box does not change twice in a second.
        !activeSessionId && isSessionDraftOpen
        ? askPlaceholder
        : !activeSessionId
          ? 'Select a session...'
          : !providerReady
            ? `Connecting to ${currentProviderName}...`
            : isAwaitingPlanReview
              ? 'Describe what should change in the plan…'
              : askPlaceholder

  const isPlan = currentModeId === 'plan'
  const sendActive = textOverride
    ? textOverride.canSubmit
    : (isAwaitingPlanReview ? text.trim().length > 0 && images.length === 0 : hasContent) &&
      !disabled &&
      !sending &&
      !pendingDraftSessionStart &&
      !sendBlockedReason &&
      !uploadingImages &&
      (images.length === 0 || imageUploadEnabled)
  const effortChoices = effortOptions ?? effortLevels.map((level) => ({ id: level, name: level }))
  // Blank until the session says otherwise: the CLI picks its own depth when
  // nothing asked, and inventing "high" here would claim a setting never sent.
  const effortControl: EffortControl | undefined =
    effortChoices.length > 0
      ? {
          choices: effortChoices,
          current: currentEffort,
          onChange: (level) => onConfigOptionChange(effortConfigId, level),
        }
      : undefined

  return {
    slashOpen,
    shellRef,
    slashMatches,
    slashActiveIndex,
    setSlashActiveIndex,
    acceptSlashCommand,
    setSlashDismissed,
    viewingAttachment,
    viewable,
    setViewingAttachment,
    isDragging,
    setIsDragging,
    onDrop,
    fileInputRef,
    addFiles,
    images,
    removeAttachment,
    textareaRef,
    text,
    updateDraft,
    onKeyDown,
    onPaste,
    placeholder,
    attachmentError,
    toolbarRef,
    sending,
    focusTextarea,
    effortControl,
    isPlan,
    draftStore,
    sendActive,
    send,
    hasContent,
  }
}

export function MessageInputView(props: MessageInputViewProps) {
  const {
    disabled,
    pendingDraftSessionStart,
    currentProviderId,
    providerModelGroups,
    currentModelId,
    configOptions,
    modeOptions,
    currentModeId,
    canChangeSettings,
    canChangeProvider,
    showModeControl,
    showModelControl,
    isStreaming,
    whileBusy,
    isAwaitingPlanReview,
    textOverride,
    attachedTop,
    draftKey,
    imageUploadEnabled,
    imageSupportMessage,
    settingsError,
    sendBlockedReason,
    usage,
    modelReroute,
    onModeChange,
    onProviderModelChange,
    onConfigOptionChange,
    onAbort,
  } = props
  const {
    slashOpen,
    shellRef,
    slashMatches,
    slashActiveIndex,
    setSlashActiveIndex,
    acceptSlashCommand,
    setSlashDismissed,
    viewingAttachment,
    viewable,
    setViewingAttachment,
    isDragging,
    setIsDragging,
    onDrop,
    fileInputRef,
    addFiles,
    images,
    removeAttachment,
    textareaRef,
    text,
    updateDraft,
    onKeyDown,
    onPaste,
    placeholder,
    attachmentError,
    toolbarRef,
    sending,
    focusTextarea,
    effortControl,
    isPlan,
    draftStore,
    sendActive,
    send,
    hasContent,
  } = useMessageInputController(props)

  return (
    // Attached under a question card or the todo list, the composer is part of
    // a stack that MessageInput frames; on its own it is the card.
    <div className={cn('flex w-full flex-col', !attachedTop && composerFrame)}>
      {slashOpen && (
        <SlashCommandPopup
          anchorRef={shellRef}
          commands={slashMatches}
          activeIndex={slashActiveIndex}
          onActiveIndexChange={setSlashActiveIndex}
          onSelect={acceptSlashCommand}
          onDismiss={() => setSlashDismissed(true)}
        />
      )}
      {viewingAttachment !== null && viewingAttachment < viewable.length && (
        <ImageViewer
          images={viewable.map((image) => ({ id: image.id, url: image.url, name: image.name }))}
          index={viewingAttachment}
          onIndexChange={setViewingAttachment}
          onClose={() => setViewingAttachment(null)}
        />
      )}
      <div
        ref={shellRef}
        className={cn(
          chatInputShell,
          'gap-1 p-1 transition-colors',
          attachedTop && 'rounded-t-none',
          // A drop target reads by fill, like every other state here.
          isDragging && 'bg-active',
        )}
        onDragEnter={(event) => {
          event.preventDefault()
          setIsDragging(true)
        }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setIsDragging(false)
        }}
        onDrop={onDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_IMAGE_TYPES.join(',')}
          multiple
          className="hidden"
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []))
            event.target.value = ''
          }}
        />
        <ComposerImageStrip
          images={images}
          className="px-2 pt-1.5 pb-0.5"
          onView={(id) => setViewingAttachment(viewable.findIndex((each) => each.id === id))}
          onRemove={removeAttachment}
        />
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) =>
            textOverride
              ? textOverride.onChange(e.target.value)
              : updateDraft((current) => ({ ...current, text: e.target.value }))
          }
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={placeholder}
          disabled={disabled}
          // Held, not disabled, while a draft launches: what it said is
          // already in the transcript, and dimming the box would flicker.
          readOnly={textOverride?.readOnly || pendingDraftSessionStart}
          rows={1}
          className={cn(chatComposerTextarea, 'max-h-[156px] overflow-y-auto')}
        />

        {(attachmentError || (images.length > 0 && imageSupportMessage)) && (
          <div className="px-2 pb-1 text-[11px] leading-4 text-amber-500" role="alert">
            {attachmentError ?? imageSupportMessage}
          </div>
        )}
        {settingsError && (
          <div className="px-2 pb-1 text-[11px] leading-4 text-amber-500" role="alert">
            {settingsError}
          </div>
        )}
        {sendBlockedReason && (
          <div className="px-2 pb-1 text-[11px] leading-4 text-amber-500" role="status">
            {sendBlockedReason}
          </div>
        )}

        <div className="flex items-center justify-between gap-1.5 px-1 pb-0.5">
          <div
            ref={toolbarRef}
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto scrollbar-hide"
          >
            <Tooltip
              content={
                isAwaitingPlanReview
                  ? 'Plan revision feedback currently supports text only'
                  : (imageSupportMessage ?? 'Attach images')
              }
            >
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={
                  disabled ||
                  !imageUploadEnabled ||
                  sending ||
                  pendingDraftSessionStart ||
                  isAwaitingPlanReview
                }
                aria-label="Attach images"
                className={cn(
                  composerChip,
                  'w-6 justify-center px-0 text-[var(--basis-text-muted)] hover:text-[var(--basis-text)]',
                )}
              >
                <PlusIcon size={12} />
              </button>
            </Tooltip>

            {showModelControl && (
              <ProviderModelPicker
                groups={providerModelGroups}
                currentProviderId={currentProviderId}
                currentModelId={currentModelId}
                onChange={onProviderModelChange}
                disabled={!canChangeSettings}
                canChangeProvider={canChangeProvider}
                shortcut="mod+shift+m"
                onDone={focusTextarea}
              />
            )}

            {modelReroute && (
              <Tooltip
                content={
                  modelReroute.detail
                    ? `The last turn ran on ${modelReroute.to}. ${modelReroute.detail}`
                    : `The last turn ran on ${modelReroute.to}.`
                }
              >
                <span
                  data-testid="model-reroute"
                  className={cn(composerChip, 'max-w-[180px] gap-1 text-[var(--basis-text-muted)]')}
                >
                  <ArrowsLeftRightIcon size={11} className="shrink-0" aria-hidden />
                  <span className="truncate">Ran on {modelReroute.to}</span>
                </span>
              </Tooltip>
            )}

            <ModelSettingsControl
              options={configOptions}
              effort={effortControl}
              onChange={onConfigOptionChange}
              disabled={!canChangeSettings}
            />

            {showModeControl && modeOptions.length > 0 && (
              <AccessControl
                options={modeOptions}
                currentModeId={currentModeId}
                onChange={onModeChange}
                disabled={!canChangeSettings}
              />
            )}

            {usage && (
              <span className="ml-1 flex shrink-0 items-center">
                <ContextMeter usage={usage} />
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {/* A borrowed composer's text is the caller's, not the draft's. */}
            {!textOverride && <DraftSyncIndicator store={draftStore} draftKey={draftKey} />}
            {isAwaitingPlanReview ? (
              <>
                <Tooltip content="Cancel planning">
                  <button
                    type="button"
                    onClick={onAbort}
                    aria-label="Cancel planning"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--basis-text-faint)] transition-colors hover:bg-red-500/10 hover:text-red-400"
                  >
                    <SquareIcon className="h-2.5 w-2.5" weight="fill" />
                  </button>
                </Tooltip>
                <Tooltip content="Request plan changes">
                  <button
                    type="button"
                    onClick={() => void send()}
                    disabled={!sendActive}
                    aria-label="Request plan changes"
                    className={cn(
                      btnSend,
                      sendActive && 'theme-btn-plan !h-6 !w-6 !rounded-full !p-0',
                      !sendActive &&
                        '!bg-[var(--basis-surface-hover)] !text-[var(--basis-text-faint)]',
                    )}
                  >
                    {sending ? (
                      <CircleNotchIcon size={13} className="animate-spin" />
                    ) : (
                      <ArrowUpIcon size={14} />
                    )}
                  </button>
                </Tooltip>
              </>
            ) : isStreaming ? (
              <>
                {/* Only with something to send: Stop alone says a turn runs. */}
                {whileBusy && (hasContent || sending) ? (
                  <FollowUpSendButton
                    whileBusy={whileBusy}
                    active={sendActive}
                    sending={sending}
                    onSend={(action) => void send(action)}
                  />
                ) : null}
                <Tooltip content="Stop" shortcut="Esc">
                  <button
                    type="button"
                    onClick={onAbort}
                    aria-label="Stop"
                    className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--basis-surface-hover)] text-[var(--basis-text-muted)] transition-colors hover:bg-red-500/10 hover:text-red-400"
                  >
                    <SquareIcon className="h-2.5 w-2.5" weight="fill" />
                  </button>
                </Tooltip>
              </>
            ) : whileBusy ? (
              // Busy but not streaming (a request waits on the user, or queued
              // messages are running): the send button queues or steers.
              <FollowUpSendButton
                whileBusy={whileBusy}
                active={sendActive}
                sending={sending}
                onSend={(action) => void send(action)}
              />
            ) : (
              <Tooltip
                content={sendActive ? (isPlan ? 'Start planning' : 'Send') : undefined}
                shortcut="⏎"
              >
                <button
                  type="button"
                  onClick={() => void send()}
                  disabled={!sendActive}
                  aria-label={isPlan ? 'Start planning' : 'Send'}
                  className={cn(
                    btnSend,
                    sendActive && isPlan && 'theme-btn-plan !rounded-full !h-6 !w-6 !p-0',
                    !sendActive &&
                      '!bg-[var(--basis-surface-hover)] !text-[var(--basis-text-faint)]',
                  )}
                >
                  {sending ? (
                    <CircleNotchIcon size={13} className="animate-spin" />
                  ) : (
                    <ArrowUpIcon size={14} />
                  )}
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

const FOLLOW_UP: Record<FollowUpAction, { label: string; description: string }> = {
  queue: { label: 'Queue', description: 'Runs when this turn ends' },
  steer: { label: 'Steer', description: 'Cuts in once the current step ends' },
}

/** A tip naming the action and its keys, the way the model picker's does. */
function ActionTip({ label, keys }: { label: string; keys: string }) {
  return (
    <span className="flex items-center gap-2">
      {label}
      <CommandMenuShortcut keys={keys} className="ml-0" />
    </span>
  )
}

/**
 * Send while the chat is busy: the button does what Enter does (queue or
 * steer), and, when the turn can take a message, a menu beside it offers both,
 * the other being Mod+Enter.
 */
function FollowUpSendButton({
  whileBusy,
  active,
  sending,
  onSend,
}: {
  whileBusy: { enter: FollowUpAction; alternate: FollowUpAction | null }
  active: boolean
  sending: boolean
  onSend: (action: FollowUpAction) => void
}) {
  const { enter, alternate } = whileBusy
  const sections = useMemo<SearchableMenuSection[]>(
    () => [
      {
        id: 'follow-up',
        options: ([enter, ...(alternate ? [alternate] : [])] as FollowUpAction[]).map((action) => ({
          id: action,
          label: FOLLOW_UP[action].label,
          description: FOLLOW_UP[action].description,
        })),
      },
    ],
    [alternate, enter],
  )
  return (
    <div className="flex shrink-0 items-center">
      {alternate ? (
        <SearchableMenu
          sections={sections}
          value={enter}
          onSelect={(id) => onSend(id as FollowUpAction)}
          disabled={!active}
          placement="above"
          align="end"
          minWidth={220}
          aria-label="Send options"
          trigger={({ ref, open, toggle, disabled }) => (
            <Tooltip
              content={
                open ? undefined : <ActionTip label={FOLLOW_UP[alternate].label} keys="mod+enter" />
              }
            >
              <button
                ref={ref}
                type="button"
                onClick={toggle}
                disabled={disabled}
                aria-label="Send options"
                aria-haspopup="menu"
                aria-expanded={open}
                className={cn(
                  'inline-flex h-6 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--basis-text-faint)] transition-colors hover:text-[var(--basis-text)] disabled:cursor-default disabled:hover:text-[var(--basis-text-faint)]',
                  open && 'text-[var(--basis-text)]',
                )}
              >
                <CaretDownIcon size={10} weight="bold" />
              </button>
            </Tooltip>
          )}
        />
      ) : null}
      <Tooltip
        content={active ? <ActionTip label={FOLLOW_UP[enter].label} keys="enter" /> : undefined}
      >
        <button
          type="button"
          onClick={() => onSend(enter)}
          disabled={!active}
          aria-label={FOLLOW_UP[enter].label}
          className={cn(
            btnSend,
            'cursor-pointer disabled:cursor-default',
            !active && '!bg-[var(--basis-surface-hover)] !text-[var(--basis-text-faint)]',
          )}
        >
          {sending ? (
            <CircleNotchIcon size={13} className="animate-spin" />
          ) : (
            <ArrowUpIcon size={14} />
          )}
        </button>
      </Tooltip>
    </div>
  )
}
