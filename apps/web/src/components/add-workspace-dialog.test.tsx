import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EnvironmentClientError,
  WIRE_COMMANDS,
  createMockEnvironmentClient as createMockClient,
  type EnvironmentClient,
  type EnvironmentCommandName,
  type MockEnvironmentClientOptions,
} from '@openmanager/environment-client'
import { AddWorkspaceDialog } from './add-workspace-dialog'

afterEach(() => {
  cleanup()
})

/** An environment from before folder browsing: the dialog asks for a typed path. */
const createMockEnvironmentClient = (options: MockEnvironmentClientOptions = {}) =>
  createMockClient({
    ...options,
    capabilities: (Object.keys(WIRE_COMMANDS) as EnvironmentCommandName[]).filter(
      (command) => command !== 'browseFolders',
    ),
  })

/** A client whose add command answers the way a server would. */
function clientRejectingWith(error: Error): EnvironmentClient {
  const client = createMockEnvironmentClient()
  return {
    ...client,
    commands: { ...client.commands, addWorkspace: () => Promise.reject(error) },
  }
}

describe('add workspace dialog without folder browsing', () => {
  it('sends the typed path to the environment, closes and hands on the project', async () => {
    const user = userEvent.setup()
    const client = createMockEnvironmentClient()
    const onClose = vi.fn()
    const onAdded = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} onAdded={onAdded} />)
    await user.type(screen.getByLabelText('Folder path'), '  /home/me/project  ')
    await user.click(screen.getByRole('button', { name: 'Add project' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.calls).toEqual([{ command: 'addWorkspace', input: { path: '/home/me/project' } }])
    expect(client.getState().workspaces['/home/me/project']).toMatchObject({ name: 'project' })
    expect(onAdded).toHaveBeenCalledExactlyOnceWith('/home/me/project')
  })

  it('shows the environment refusal in place and keeps the typed path', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const client = clientRejectingWith(
      new EnvironmentClientError('not_found', 'No folder exists at that path on this environment.'),
    )
    render(<AddWorkspaceDialog client={client} open onClose={onClose} />)
    await user.type(screen.getByLabelText('Folder path'), 'C:\\missing')
    await user.click(screen.getByRole('button', { name: 'Add project' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No folder exists at that path on this environment.',
    )
    expect(screen.getByLabelText('Folder path')).toHaveValue('C:\\missing')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('refuses an empty path without asking the environment', async () => {
    const user = userEvent.setup()
    const client = createMockEnvironmentClient()
    render(<AddWorkspaceDialog client={client} open onClose={() => undefined} />)
    await user.click(screen.getByRole('button', { name: 'Add project' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the path of a folder')
    expect(client.calls).toEqual([])
  })

  it('closes on cancel and on Escape without adding anything', async () => {
    const user = userEvent.setup()
    const client = createMockEnvironmentClient()
    const onClose = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} />)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(client.calls).toEqual([])
  })

  it('ignores Escape while the environment is still answering', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const client = createMockEnvironmentClient()
    const pending: EnvironmentClient = {
      ...client,
      commands: { ...client.commands, addWorkspace: () => new Promise(() => undefined) },
    }
    render(<AddWorkspaceDialog client={pending} open onClose={onClose} />)
    await user.type(screen.getByLabelText('Folder path'), '/home/me/project')
    await user.click(screen.getByRole('button', { name: 'Add project' }))
    expect(await screen.findByRole('button', { name: 'Adding…' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('renders nothing while closed', () => {
    render(
      <AddWorkspaceDialog
        client={createMockEnvironmentClient()}
        open={false}
        onClose={() => undefined}
      />,
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

const FOLDERS = {
  'C:\\': ['Users'],
  'C:\\Users': ['you'],
  'C:\\Users\\you': ['code', '.config', 'Documents'],
  'C:\\Users\\you\\code': ['tend', 'openmanager', 'openmanager-web'],
  'C:\\Users\\you\\code\\openmanager': [],
  'C:\\Users\\you\\code\\openmanager-web': [],
  'C:\\Users\\you\\code\\tend': [],
  'C:\\Users\\you\\Documents': [],
}

function browsingClient(
  options: Omit<MockEnvironmentClientOptions, 'seed'> & { startsIn?: string } = {},
) {
  return createMockClient({
    ...options,
    seed: {
      folders: FOLDERS,
      home: 'C:\\Users\\you',
      environmentSettings: { addProjectStartsIn: options.startsIn ?? '' },
    },
  })
}

const rows = () => screen.queryAllByRole('option').map((row) => row.textContent)
const field = () => screen.getByLabelText<HTMLInputElement>('Folder path')

describe('add project folder browser', () => {
  it('opens in the home folder, listing its folders without the dot ones', async () => {
    render(<AddWorkspaceDialog client={browsingClient()} open onClose={() => undefined} />)
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\'))
    expect(rows()).toEqual(['code', 'Documents'])
  })

  it('opens where the environment setting says', async () => {
    render(
      <AddWorkspaceDialog
        client={browsingClient({ startsIn: 'C:\\Users\\you\\code' })}
        open
        onClose={() => undefined}
      />,
    )
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\code\\'))
    expect(rows()).toEqual(['openmanager', 'openmanager-web', 'tend'])
  })

  it('narrows by what is typed, steps in with Enter and back out with Alt+Up', async () => {
    const user = userEvent.setup()
    render(<AddWorkspaceDialog client={browsingClient()} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['code', 'Documents']))
    await user.type(field(), 'co')
    expect(rows()).toEqual(['code', 'New folder “co”Create it and add it as a project'])
    await user.keyboard('{Enter}')
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\code\\'))
    await waitFor(() => expect(rows()).toEqual(['openmanager', 'openmanager-web', 'tend']))
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\'))
  })

  it('shows dot folders once the typed name starts with a dot', async () => {
    const user = userEvent.setup()
    render(<AddWorkspaceDialog client={browsingClient()} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['code', 'Documents']))
    await user.type(field(), '.')
    expect(rows()).toEqual(['.config'])
  })

  it('adds the folder the field names with Ctrl+Enter and closes', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const onClose = vi.fn()
    const onAdded = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} onAdded={onAdded} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    // "openmanager" also prefixes "openmanager-web": the exact name wins.
    await user.type(field(), 'openmanager')
    expect(screen.getByRole('button', { name: /Add openmanager/ })).toBeEnabled()
    await user.keyboard('{Control>}{Enter}{/Control}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.calls.filter((call) => call.command === 'addWorkspace')).toEqual([
      { command: 'addWorkspace', input: { path: 'C:\\Users\\you\\code\\openmanager' } },
    ])
    expect(onAdded).toHaveBeenCalledExactlyOnceWith('C:\\Users\\you\\code\\openmanager')
  })

  it('adds the listed folder itself from the button', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const onClose = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} />)
    await user.click(await screen.findByRole('button', { name: /Add code/ }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.getState().workspaces['C:\\Users\\you\\code']).toMatchObject({ name: 'code' })
  })

  it('keeps the palette open and says why when the environment refuses', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const client = browsingClient()
    const refusing: EnvironmentClient = {
      ...client,
      commands: {
        ...client.commands,
        addWorkspace: () =>
          Promise.reject(
            new EnvironmentClientError('conflict', 'That folder is already a project.'),
          ),
      },
    }
    render(<AddWorkspaceDialog client={refusing} open onClose={onClose} />)
    await user.click(await screen.findByRole('button', { name: /Add you/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That folder is already a project.')
    expect(onClose).not.toHaveBeenCalled()
    expect(field()).toHaveValue('C:\\Users\\you\\')
  })

  it('opens at home when the start folder has gone', async () => {
    render(
      <AddWorkspaceDialog
        client={browsingClient({ startsIn: 'C:\\Users\\you\\gone' })}
        open
        onClose={() => undefined}
      />,
    )
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\'))
  })

  it('ignores rows of the last folder while the next one loads', async () => {
    const user = userEvent.setup()
    const client = browsingClient()
    const browseFolders = client.commands.browseFolders
    const slow: EnvironmentClient = {
      ...client,
      commands: {
        ...client.commands,
        browseFolders: (path, prefix) =>
          path === 'C:\\Users\\you\\code\\'
            ? new Promise(() => undefined)
            : browseFolders(path, prefix),
      },
    }
    render(<AddWorkspaceDialog client={slow} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['code', 'Documents']))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\code\\'))
    // Home's rows are still up; Enter must not step into one of them.
    expect(rows()).toEqual(['code', 'Documents'])
    await user.keyboard('{Enter}')
    expect(field()).toHaveValue('C:\\Users\\you\\code\\')
  })

  it('reaches every folder of one too large to send whole by asking with the prefix', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const browseFolders = client.commands.browseFolders
    const partial: EnvironmentClient = {
      ...client,
      commands: {
        ...client.commands,
        // The environment could only fit the first folder in its frame.
        browseFolders: async (path, prefix) => {
          const listing = await browseFolders(path, prefix)
          if (prefix !== undefined) return listing
          return { ...listing, entries: listing.entries.slice(0, 1), omitted: 2 }
        },
      },
    }
    render(<AddWorkspaceDialog client={partial} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['openmanager']))
    expect(screen.getByText(/2 more folders not shown/)).toBeInTheDocument()
    await user.type(field(), 'te')
    await waitFor(() =>
      expect(rows()).toEqual(['tend', 'New folder “te”Create it and add it as a project']),
    )
    expect(client.calls).toContainEqual({
      command: 'browseFolders',
      input: { path: 'C:\\Users\\you\\code\\', prefix: 'te' },
    })
  })

  it('cannot go above a drive root', async () => {
    render(
      <AddWorkspaceDialog
        client={browsingClient({ startsIn: 'C:\\' })}
        open
        onClose={() => undefined}
      />,
    )
    await waitFor(() => expect(field()).toHaveValue('C:\\'))
    expect(screen.getByRole('button', { name: 'Parent folder' })).toBeDisabled()
  })
})

describe('add project from a GitHub URL', () => {
  const githubField = () => screen.getByLabelText<HTMLInputElement>('GitHub repository URL')

  it('offers Folder and GitHub URL side by side when the environment can clone', async () => {
    render(<AddWorkspaceDialog client={browsingClient()} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['code', 'Documents']))
    expect(screen.getByRole('tab', { name: /Folder/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /GitHub URL/ })).toBeInTheDocument()
  })

  it('has no GitHub URL option on an environment that cannot clone', async () => {
    const client = browsingClient({
      capabilities: (Object.keys(WIRE_COMMANDS) as EnvironmentCommandName[]).filter(
        (command) => command !== 'cloneRepository',
      ),
    })
    render(<AddWorkspaceDialog client={client} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['code', 'Documents']))
    expect(screen.queryByRole('tab', { name: /GitHub URL/ })).not.toBeInTheDocument()
  })

  it('clones into the folder Folder is showing, then closes and hands on the project', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const onClose = vi.fn()
    const onAdded = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} onAdded={onAdded} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.click(screen.getByRole('tab', { name: /GitHub URL/ }))
    await user.type(githubField(), 'https://github.com/acme/widgets')
    expect(rows()).toEqual(['acme/widgetsClone into C:\\Users\\you\\code\\widgets'])
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.calls.filter((call) => call.command === 'cloneRepository')).toEqual([
      {
        command: 'cloneRepository',
        input: { url: 'https://github.com/acme/widgets', parentPath: 'C:\\Users\\you\\code' },
      },
    ])
    expect(onAdded).toHaveBeenCalledExactlyOnceWith('C:\\Users\\you\\code\\widgets')
  })

  it('moves to GitHub URL by itself when a GitHub link is pasted into the folder path', async () => {
    const user = userEvent.setup()
    render(<AddWorkspaceDialog client={browsingClient()} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toEqual(['code', 'Documents']))
    await user.clear(field())
    await user.click(field())
    await user.paste('https://github.com/acme/widgets')
    await waitFor(() => expect(githubField()).toHaveValue('https://github.com/acme/widgets'))
    expect(screen.getByRole('tab', { name: /GitHub URL/ })).toHaveAttribute('aria-selected', 'true')
    // Back in Folder, the URL is not left in the path field.
    await user.click(screen.getByRole('tab', { name: /Folder/ }))
    await waitFor(() => expect(field()).toHaveValue('C:\\Users\\you\\'))
  })

  it('answers Enter straight after a pasted link switches tabs, without a click', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const onClose = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.click(field())
    await user.clear(field())
    await user.paste('https://github.com/acme/widgets')
    await waitFor(() => expect(githubField()).toHaveFocus())
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.calls.filter((call) => call.command === 'cloneRepository')).toEqual([
      {
        command: 'cloneRepository',
        input: { url: 'https://github.com/acme/widgets', parentPath: 'C:\\Users\\you\\code' },
      },
    ])
  })

  it('still clones when the start folder cannot be listed, leaving the folder to the environment', async () => {
    const user = userEvent.setup()
    const client = browsingClient()
    const unlisted: EnvironmentClient = {
      ...client,
      commands: {
        ...client.commands,
        browseFolders: () =>
          Promise.reject(new EnvironmentClientError('unavailable', 'Cannot list folders.')),
      },
    }
    const onClose = vi.fn()
    render(<AddWorkspaceDialog client={unlisted} open onClose={onClose} />)
    await user.click(screen.getByRole('tab', { name: /GitHub URL/ }))
    await user.type(githubField(), 'acme/widgets')
    await waitFor(() => expect(rows()).toEqual(['acme/widgetsClone into where Add project starts']))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.calls.filter((call) => call.command === 'cloneRepository')).toEqual([
      { command: 'cloneRepository', input: { url: 'acme/widgets' } },
    ])
  })

  it('says when the text is not a GitHub repository and clones nothing', async () => {
    const user = userEvent.setup()
    const client = browsingClient()
    render(<AddWorkspaceDialog client={client} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toHaveLength(2))
    await user.click(screen.getByRole('tab', { name: /GitHub URL/ }))
    expect(screen.getByText(/Paste a GitHub repository URL/)).toBeInTheDocument()
    await user.type(githubField(), 'https://gitlab.com/acme/widgets{Enter}')
    expect(screen.getByText('That is not a GitHub repository URL.')).toBeInTheDocument()
    expect(client.calls.some((call) => call.command === 'cloneRepository')).toBe(false)
  })

  it('keeps the palette open and says why when the clone is refused', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const onClose = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.click(screen.getByRole('tab', { name: /GitHub URL/ }))
    // A folder of that name is already there.
    await user.type(githubField(), 'acme/tend{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('already exists')
    expect(githubField()).toHaveValue('acme/tend')
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('add project as a new folder', () => {
  it('offers to create a name the folder does not hold, after the folders it matches', async () => {
    const user = userEvent.setup()
    render(
      <AddWorkspaceDialog
        client={browsingClient({ startsIn: 'C:\\Users\\you\\code' })}
        open
        onClose={() => undefined}
      />,
    )
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.type(field(), 'open')
    expect(rows()).toEqual([
      'openmanager',
      'openmanager-web',
      'New folder “open”Create it and add it as a project',
    ])
    // A name that is there is opened, not offered again.
    await user.type(field(), 'manager')
    expect(rows()).toEqual(['openmanager', 'openmanager-web'])
  })

  it('creates the folder with Enter, adds it, closes and hands on the project', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const onClose = vi.fn()
    const onAdded = vi.fn()
    render(<AddWorkspaceDialog client={client} open onClose={onClose} onAdded={onAdded} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.type(field(), 'my-app')
    expect(rows()).toEqual(['New folder “my-app”Create it and add it as a project'])
    expect(screen.getByRole('button', { name: /Create my-app/ })).toBeEnabled()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(client.calls.filter((call) => call.command === 'createProjectFolder')).toEqual([
      { command: 'createProjectFolder', input: { path: 'C:\\Users\\you\\code\\my-app' } },
    ])
    expect(onAdded).toHaveBeenCalledExactlyOnceWith('C:\\Users\\you\\code\\my-app')
  })

  it('keeps the palette open and says why when the environment refuses', async () => {
    const user = userEvent.setup()
    const client = browsingClient({ startsIn: 'C:\\Users\\you\\code' })
    const refusing: EnvironmentClient = {
      ...client,
      commands: {
        ...client.commands,
        createProjectFolder: () =>
          Promise.reject(
            new EnvironmentClientError(
              'validation',
              'A folder name cannot hold any of < > : " | ? *.',
            ),
          ),
      },
    }
    const onClose = vi.fn()
    render(<AddWorkspaceDialog client={refusing} open onClose={onClose} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.type(field(), 'bad?name{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('cannot hold')
    expect(field()).toHaveValue('C:\\Users\\you\\code\\bad?name')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('offers no new folder on an environment that cannot make one', async () => {
    const user = userEvent.setup()
    const client = browsingClient({
      startsIn: 'C:\\Users\\you\\code',
      capabilities: (Object.keys(WIRE_COMMANDS) as EnvironmentCommandName[]).filter(
        (command) => command !== 'createProjectFolder',
      ),
    })
    render(<AddWorkspaceDialog client={client} open onClose={() => undefined} />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await user.type(field(), 'my-app')
    expect(rows()).toEqual([])
    expect(screen.getByText('No folder here starts with “my-app”.')).toBeInTheDocument()
  })
})
