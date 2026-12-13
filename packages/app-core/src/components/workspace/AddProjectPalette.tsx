import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  ArrowUpIcon,
  CircleNotchIcon,
  FolderPlusIcon,
  FolderSimpleIcon,
  GithubLogoIcon,
} from '@phosphor-icons/react'
import type { FilesystemListing } from '@openmanager/environment-client'
import { looksLikeGitHubUrl, parseGitHubRepository } from '@openmanager/protocol'
import { Button } from '../fluid/ui/button'
import {
  CommandMenu,
  CommandMenuDialog,
  CommandMenuEmpty,
  CommandMenuInput,
  CommandMenuItem,
  CommandMenuList,
  CommandMenuShortcut,
  type CommandMenuItemData,
} from '../fluid/ui/command-menu'
import { TabsSubtle, TabsSubtleItem } from '../fluid/ui/tabs-subtle'
import { phosphorIcon } from '../fluid/lib/icon-context'
import {
  addTarget,
  asFolderInput,
  folderName,
  joinFolder,
  splitBrowseInput,
  visibleFolders,
} from './folder-browser'

const FolderIcon = phosphorIcon(FolderSimpleIcon)
const FolderPlus = phosphorIcon(FolderPlusIcon)
const GitHubIcon = phosphorIcon(GithubLogoIcon)
const Spinner = phosphorIcon(CircleNotchIcon, 'animate-spin')

export interface AddProjectPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * Lists a folder on the environment; no path lists where Add project
   * starts, and a prefix lists only the children whose names start with it.
   */
  browse: (path?: string, prefix?: string) => Promise<FilesystemListing>
  /** Registers the folder. A rejection is shown in place and the palette stays open. */
  onAdd: (path: string) => Promise<void>
  /**
   * Makes a new, empty folder at `path` and adds it as a project. Given,
   * typing a name that is not in the folder offers to create it.
   */
  onCreate?: (path: string) => Promise<void>
  /**
   * Clones a GitHub repository into a new folder inside `parentPath` (or,
   * without one, where Add project starts) and adds it as a project. Given,
   * the palette offers GitHub URL beside Folder; a rejection is shown in
   * place, as for `onAdd`.
   */
  onClone?: (url: string, parentPath?: string) => Promise<void>
  /**
   * The words for another use of the same browser, such as choosing where
   * Add project starts. Omitted, it reads as Add project.
   */
  labels?: FolderPaletteLabels
}

export interface FolderPaletteLabels {
  title: string
  description: string
  /** The button for a folder, e.g. `Add openmanager`. */
  action: (folderName: string) => string
  /** The button while no folder can be taken. */
  idle: string
  busy: string
  /** What the list says in a folder with no folders inside, where Enter takes it. */
  emptyFolder: string
}

const ADD_PROJECT_LABELS: FolderPaletteLabels = {
  title: 'Add a project',
  description: "Browse the environment's folders and add one as a project.",
  action: (name) => `Add ${name}`,
  idle: 'Add project',
  busy: 'Adding…',
  emptyFolder: 'No folders inside. Enter adds this one.',
}

/**
 * Add project as a folder browser, after T3 Code's: the field is a path on
 * the environment's machine, the rows are the folders inside the part typed
 * so far, and the text after the last separator narrows them. Enter steps
 * into the highlighted folder; Ctrl/⌘+Enter adds the one the field names.
 */
export function AddProjectPalette({
  open,
  onOpenChange,
  browse,
  onAdd,
  onCreate,
  onClone,
  labels = ADD_PROJECT_LABELS,
}: AddProjectPaletteProps) {
  // Adding holds the palette open, so the outcome has somewhere to land.
  const [busy, setBusy] = useState(false)
  const setOpen = useCallback(
    (next: boolean) => {
      if (!next && busy) return
      onOpenChange(next)
    },
    [busy, onOpenChange],
  )
  return (
    <CommandMenuDialog
      title={labels.title}
      description={onClone ? ADD_PROJECT_WITH_CLONE_DESCRIPTION : labels.description}
      open={open}
      onOpenChange={setOpen}
      shortcut={null}
      className="max-w-[640px]"
    >
      <ProjectSources
        browse={browse}
        onAdd={onAdd}
        onCreate={onCreate}
        onClone={onClone}
        labels={labels}
        busy={busy}
        setBusy={setBusy}
        close={() => onOpenChange(false)}
      />
    </CommandMenuDialog>
  )
}

const ADD_PROJECT_WITH_CLONE_DESCRIPTION =
  "Add one of the environment's folders as a project, make a new one, or clone a GitHub repository into one."

type Source = 'folder' | 'github'

const SOURCES: ReadonlyArray<{ value: Source; label: string; icon: typeof FolderIcon }> = [
  { value: 'folder', label: 'Folder', icon: FolderIcon },
  { value: 'github', label: 'GitHub URL', icon: GitHubIcon },
]

type SourceProps = Pick<AddProjectPaletteProps, 'browse' | 'onAdd' | 'onCreate' | 'onClone'> & {
  labels: FolderPaletteLabels
  busy: boolean
  setBusy: (busy: boolean) => void
  close: () => void
}

/**
 * The two ways to add a project, one field between them: Folder browses
 * the environment, GitHub URL clones a repository into the folder Folder
 * last showed. Each keeps what was typed in it while the other is up, and
 * a GitHub URL pasted into Folder moves there by itself.
 */
function ProjectSources(props: SourceProps) {
  const { onClone, busy } = props
  const [source, setSource] = useState<Source>('folder')
  const [folderQuery, setFolderQuery] = useState('')
  const [githubQuery, setGithubQuery] = useState('')
  // The folder Folder showed last, absolute: where a clone goes.
  const [folderPath, setFolderPath] = useState<string | null>(null)

  const tabs = onClone ? (
    <div
      // Tabs are buttons; a pointer pick must not take focus from the field.
      onMouseDown={(event) => event.preventDefault()}
      className="flex shrink-0 items-center px-2.5 pb-1.5"
    >
      <TabsSubtle
        size="compact"
        selectedIndex={SOURCES.findIndex((each) => each.value === source)}
        onSelect={(index) => {
          if (!busy) setSource(SOURCES[index]!.value)
        }}
        aria-label="Add project from"
      >
        {SOURCES.map((each, index) => (
          <TabsSubtleItem key={each.value} index={index} label={each.label} icon={each.icon} />
        ))}
      </TabsSubtle>
    </div>
  ) : null

  if (source === 'github' && onClone) {
    return (
      <GitHubCloner
        {...props}
        onClone={onClone}
        tabs={tabs}
        query={githubQuery}
        setQuery={setGithubQuery}
        parentPath={folderPath}
        onFolder={setFolderPath}
      />
    )
  }
  return (
    <FolderBrowser
      {...props}
      tabs={tabs}
      query={folderQuery}
      setQuery={setFolderQuery}
      onType={(next) => {
        if (onClone && looksLikeGitHubUrl(next)) {
          setGithubQuery(next.trim())
          setSource('github')
          return
        }
        setFolderQuery(next)
      }}
      onFolder={setFolderPath}
    />
  )
}

/**
 * Keep the field focused whenever it can be typed in: when it mounts (a tab
 * switch replaces it, and a pasted URL must still answer Enter) and when a
 * refused add gives it back. The caret goes to the end of what is there.
 */
function useFieldFocus(busy: boolean) {
  const fieldRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const field = fieldRef.current
    if (busy || !field) return
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  }, [busy])
  return fieldRef
}

type Listed = { ok: true; listing: FilesystemListing } | { ok: false; message: string }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const passAll = () => true

function FolderBrowser({
  browse,
  onAdd,
  onCreate,
  labels,
  busy,
  setBusy,
  close,
  tabs,
  query,
  setQuery,
  onType,
  onFolder,
}: SourceProps & {
  tabs: ReactNode
  query: string
  setQuery: (query: string | ((current: string) => string)) => void
  /** What the user typed or pasted, as against where the browser moved the field. */
  onType: (query: string) => void
  onFolder: (path: string) => void
}) {
  // Every folder listed while the palette is open, by the spelling the field
  // used for it, so stepping back into one is instant.
  const [listed, setListed] = useState<Record<string, Listed>>({})
  const requested = useRef(new Set<string>())
  const [started, setStarted] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const fieldRef = useFieldFocus(busy)

  const remember = useCallback((key: string, result: Listed) => {
    setListed((current) => ({ ...current, [key]: result }))
  }, [])

  // Open where Add project starts, and show that folder's real path.
  useEffect(() => {
    let live = true
    browse().then(
      (listing) => {
        if (!live) return
        const input = asFolderInput(listing.path)
        requested.current.add(input)
        remember(input, { ok: true, listing })
        setQuery((current) => (current === '' ? input : current))
        setStarted(true)
      },
      (error: unknown) => {
        if (!live) return
        setAddError(messageOf(error))
        setStarted(true)
      },
    )
    return () => {
      live = false
    }
  }, [browse, remember, setQuery])

  const { folder, filter } = splitBrowseInput(query)

  // List the folder the field names, once per spelling. A listing that
  // arrives after the field has moved on is still kept for later.
  useEffect(() => {
    if (!started || folder === null || requested.current.has(folder)) return
    requested.current.add(folder)
    browse(folder).then(
      (listing) => remember(folder, { ok: true, listing }),
      (error: unknown) => remember(folder, { ok: false, message: messageOf(error) }),
    )
  }, [browse, folder, started, remember])

  // A folder too big to send whole is asked for again by the typed prefix,
  // so every child stays reachable.
  const base = folder === null ? undefined : listed[folder]
  const narrowKey =
    folder !== null && filter && base?.ok && base.listing.omitted > 0
      ? `${folder}\u0000${filter}`
      : null
  useEffect(() => {
    if (narrowKey === null || folder === null || requested.current.has(narrowKey)) return
    requested.current.add(narrowKey)
    browse(folder, filter).then(
      (listing) => remember(narrowKey, { ok: true, listing }),
      (error: unknown) => remember(narrowKey, { ok: false, message: messageOf(error) }),
    )
  }, [browse, folder, filter, narrowKey, remember])
  const narrowed = narrowKey === null ? undefined : listed[narrowKey]
  const narrowing = narrowKey !== null && !narrowed

  // While the next folder loads, the last one stays up rather than flashing
  // empty; nothing acts on it until the field's own folder has arrived.
  const current = narrowed ?? base
  const currentKey = narrowed ? narrowKey : folder
  const [shownKey, setShownKey] = useState<string | null>(null)
  if (current && currentKey !== shownKey) setShownKey(currentKey)
  const shown = current ?? (folder === null || shownKey === null ? undefined : listed[shownKey])
  const listing = current?.ok ? current.listing : null
  const listedPath = listing?.path
  useEffect(() => {
    if (listedPath) onFolder(listedPath)
  }, [listedPath, onFolder])

  // A name the folder does not hold can be made, when the host can make one.
  // Not while a folder too big to send whole is still being searched by the
  // name: one of the folders left out may be it.
  const newFolder =
    onCreate && !narrowing && listing?.readable && filter && filter !== '.' && filter !== '..'
      ? listing.entries.some((entry) => entry.name.toLowerCase() === filter.toLowerCase())
        ? null
        : joinFolder(listing.path, filter)
      : null

  const create = async () => {
    if (busy || !newFolder || !onCreate) return
    setBusy(true)
    setAddError(null)
    try {
      await onCreate(newFolder)
      setBusy(false)
      close()
    } catch (error) {
      setAddError(messageOf(error))
      setBusy(false)
    }
  }
  // The row reads the latest `create` through a ref: it is rebuilt with the
  // folder rows, not on every render.
  const createRef = useRef(create)
  createRef.current = create

  const items = useMemo<CommandMenuItemData[]>(() => {
    if (!shown?.ok) return []
    const folders = visibleFolders(shown.listing.entries, current ? filter : '').map((entry) => ({
      value: entry.path,
      label: entry.name,
      icon: FolderIcon,
      action: `Open ${entry.name}`,
      keepOpen: true,
      onSelect: () => {
        // A row of the last folder, still up while the next one loads.
        if (!current) return
        setAddError(null)
        setQuery(asFolderInput(entry.path))
      },
    }))
    if (!newFolder) return folders
    return [
      ...folders,
      {
        value: `new-folder:${newFolder}`,
        label: `New folder “${filter}”`,
        description: busy ? 'Creating…' : 'Create it and add it as a project',
        icon: busy ? Spinner : FolderPlus,
        action: 'Create',
        keepOpen: true,
        onSelect: () => void createRef.current(),
      },
    ]
  }, [shown, current, filter, setQuery, newFolder, busy])
  const omitted = shown?.ok ? shown.listing.omitted : 0

  const target = listing ? addTarget(listing, filter) : null

  const add = async () => {
    if (!target) {
      await create()
      return
    }
    if (busy) return
    setBusy(true)
    setAddError(null)
    try {
      await onAdd(target)
      setBusy(false)
      close()
    } catch (error) {
      setAddError(messageOf(error))
      setBusy(false)
    }
  }

  const up = () => {
    if (!listing?.parentPath) return
    setAddError(null)
    setQuery(asFolderInput(listing.parentPath))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    // With no rows there is nothing to step into, so Enter adds.
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || items.length === 0)) {
      event.preventDefault()
      void add()
    } else if (event.key === 'ArrowUp' && event.altKey) {
      event.preventDefault()
      up()
    }
  }

  let empty: string
  if (!started) empty = 'Loading…'
  else if (folder === null) empty = 'Type a folder path, starting with ~, / or a drive like C:\\.'
  else if (!shown || narrowing) empty = 'Loading…'
  else if (!shown.ok) empty = shown.message
  else if (!shown.listing.readable) empty = 'This folder cannot be opened.'
  else if (filter && current) empty = `No folder here starts with “${filter}”.`
  else empty = labels.emptyFolder

  return (
    <CommandMenu
      items={items}
      filter={passAll}
      query={query}
      onQueryChange={(next) => {
        setAddError(null)
        onType(next)
      }}
    >
      {/* The field's own row sizes to its content; let it take the width
          left of the Up button so a long path isn't clipped. */}
      <div className="flex shrink-0 items-center pl-2.5 [&>[data-slot=command-menu-input]]:min-w-0 [&>[data-slot=command-menu-input]]:flex-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-compact"
          aria-label="Parent folder"
          title="Parent folder (Alt+↑)"
          disabled={!listing?.parentPath || busy}
          // Keep the field focused: the palette is driven from the keyboard.
          onMouseDown={(event) => event.preventDefault()}
          onClick={up}
        >
          <ArrowUpIcon />
        </Button>
        <CommandMenuInput
          ref={fieldRef}
          icon={null}
          aria-label="Folder path"
          placeholder="~/ or C:\"
          disabled={busy}
          onKeyDown={onKeyDown}
          className="text-[15px] leading-6"
        />
      </div>
      {tabs}
      {addError ? (
        <p role="alert" className="shrink-0 px-4 pb-2 text-[13px] text-destructive">
          {addError}
        </p>
      ) : null}
      <CommandMenuList
        className="gap-0 px-1.5 pb-1.5 pt-0.5"
        renderItem={(item) => (
          <CommandMenuItem value={item.value} className="h-9 gap-3 px-3 text-[14px]" />
        )}
      >
        <CommandMenuEmpty>{empty}</CommandMenuEmpty>
      </CommandMenuList>
      {omitted > 0 ? (
        <p className="shrink-0 px-4 pt-1 text-[12px] text-muted-foreground">
          {omitted.toLocaleString()} more {omitted === 1 ? 'folder' : 'folders'} not shown. Type the
          start of a name to find one.
        </p>
      ) : null}
      <div className="flex h-11 shrink-0 items-center gap-4 px-4 text-[12px] text-muted-foreground">
        <span className="flex items-center gap-1.5 pointer-coarse:hidden">
          Open <CommandMenuShortcut keys="enter" className="ml-0" />
        </span>
        <span className="flex items-center gap-1.5 pointer-coarse:hidden">
          Up <CommandMenuShortcut keys="alt+up" className="ml-0" />
        </span>
        <Button
          type="button"
          variant="secondary"
          size="compact"
          className="ml-auto min-w-0 max-w-[60%]"
          disabled={(!target && !newFolder) || busy}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void add()}
        >
          <span className="truncate">
            {busy
              ? labels.busy
              : target
                ? labels.action(folderName(target))
                : newFolder
                  ? `Create ${folderName(newFolder)}`
                  : labels.idle}
          </span>
          <CommandMenuShortcut keys="mod+enter" className="ml-1" />
        </Button>
      </div>
    </CommandMenu>
  )
}

/**
 * Clone a GitHub repository as a project. The field takes the repository's
 * URL as pasted; the one row is the clone it names and where it goes, and
 * Enter (or a click on it) clones it. No footer: the row says it all. The clone can take a while, so the
 * palette stays up, busy, until the environment has registered it.
 */
function GitHubCloner({
  onClone,
  busy,
  setBusy,
  close,
  tabs,
  query,
  setQuery,
  parentPath,
  onFolder,
  browse,
}: SourceProps & {
  onClone: NonNullable<AddProjectPaletteProps['onClone']>
  tabs: ReactNode
  query: string
  setQuery: (query: string) => void
  parentPath: string | null
  onFolder: (path: string) => void
}) {
  const [cloneError, setCloneError] = useState<string | null>(null)
  const fieldRef = useFieldFocus(busy)
  // Folder may not have shown a folder yet (a URL pasted at once, or a
  // listing that failed): find where Add project starts here instead, and
  // failing that, let the environment pick it.
  const [startUnknown, setStartUnknown] = useState(false)
  useEffect(() => {
    if (parentPath !== null) return
    let live = true
    browse().then(
      (listing) => {
        if (live) onFolder(listing.path)
      },
      () => {
        if (live) setStartUnknown(true)
      },
    )
    return () => {
      live = false
    }
  }, [browse, onFolder, parentPath])

  const repository = parseGitHubRepository(query)
  const canClone = repository !== null && (parentPath !== null || startUnknown)
  const where = !repository
    ? null
    : parentPath !== null
      ? joinFolder(parentPath, repository.repo)
      : startUnknown
        ? 'where Add project starts'
        : null

  const clone = async () => {
    if (busy || !repository || !canClone) return
    setBusy(true)
    setCloneError(null)
    try {
      await onClone(query.trim(), parentPath ?? undefined)
      setBusy(false)
      close()
    } catch (error) {
      setCloneError(messageOf(error))
      setBusy(false)
    }
  }

  const items: CommandMenuItemData[] =
    repository && where
      ? [
          {
            value: 'clone',
            label: `${repository.owner}/${repository.repo}`,
            description: busy ? `Cloning into ${where}…` : `Clone into ${where}`,
            icon: busy ? Spinner : GitHubIcon,
            action: 'Clone',
            keepOpen: true,
            onSelect: () => void clone(),
          },
        ]
      : []

  let empty: string
  if (!query.trim()) empty = 'Paste a GitHub repository URL, like https://github.com/owner/repo.'
  else if (!repository) empty = 'That is not a GitHub repository URL.'
  else empty = 'Loading where to clone it…'

  return (
    <CommandMenu
      items={items}
      filter={passAll}
      query={query}
      onQueryChange={(next) => {
        setCloneError(null)
        setQuery(next)
      }}
    >
      <div className="flex shrink-0 items-center pl-2.5 [&>[data-slot=command-menu-input]]:min-w-0 [&>[data-slot=command-menu-input]]:flex-1">
        <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground">
          <GithubLogoIcon className="size-4" aria-hidden="true" />
        </span>
        <CommandMenuInput
          ref={fieldRef}
          icon={null}
          aria-label="GitHub repository URL"
          placeholder="https://github.com/owner/repo"
          disabled={busy}
          className="text-[15px] leading-6"
        />
      </div>
      {tabs}
      {cloneError ? (
        <p role="alert" className="shrink-0 px-4 pb-2 text-[13px] text-destructive">
          {cloneError}
        </p>
      ) : null}
      <CommandMenuList
        className="gap-0 px-1.5 pb-1.5 pt-0.5"
        renderItem={(item) => (
          <CommandMenuItem value={item.value} className="h-9 gap-3 px-3 text-[14px]" />
        )}
      >
        <CommandMenuEmpty>{empty}</CommandMenuEmpty>
      </CommandMenuList>
    </CommandMenu>
  )
}
