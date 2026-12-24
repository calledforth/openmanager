import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BUSY_TIMEOUT_MS,
  DATABASE_FILENAME,
  configureConnection,
  openEnvironmentDatabase,
} from '../src/db/database.js'
import {
  SchemaTooNewError,
  readSchemaVersion,
  runMigrations,
  type Migration,
} from '../src/db/migrate.js'
import { MIGRATIONS } from '../src/db/migrations.js'

const directories: string[] = []
const databases: DatabaseSync[] = []

async function dataDir() {
  const directory = await mkdtemp(join(tmpdir(), 'openmanager-migrate-test-'))
  directories.push(directory)
  return directory
}

function openRaw(path: string): DatabaseSync {
  const database = new DatabaseSync(path)
  databases.push(database)
  configureConnection(database)
  return database
}

function tableNames(database: DatabaseSync): string[] {
  return database
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all()
    .map((row) => (row as { name: string }).name)
}

const sequential: readonly Migration[] = [
  {
    version: 1,
    name: 'items',
    up(database) {
      database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY) STRICT')
    },
  },
  {
    version: 2,
    name: 'items_name',
    up(database) {
      database.exec('ALTER TABLE items ADD COLUMN name TEXT')
    },
  },
]

afterEach(async () => {
  for (const database of databases.splice(0)) {
    try {
      database.close()
    } catch {
      /* already closed in the test body */
    }
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

describe('schema migrations', () => {
  it('initializes a fresh database to the latest numbered version', async () => {
    const database = openEnvironmentDatabase(await dataDir())
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('PRAGMA user_version').get() as { user_version: number }).toEqual({
      user_version: 39,
    })
    expect(database.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).toEqual({
      journal_mode: 'wal',
    })
    expect(database.prepare('PRAGMA synchronous').get() as { synchronous: number }).toEqual({
      synchronous: 1,
    })
    expect(database.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).toEqual({
      foreign_keys: 1,
    })
    expect(database.prepare('PRAGMA busy_timeout').get() as { timeout: number }).toEqual({
      timeout: BUSY_TIMEOUT_MS,
    })
    expect(tableNames(database)).toEqual([
      'attachments',
      'audit_events',
      'authorized_clients',
      'composer_listings',
      'drafts',
      'environment_metadata',
      'environment_settings',
      'event_format',
      'event_id_tombstones',
      'event_log',
      'event_streams',
      'interactions',
      'message_parts',
      'message_search',
      'message_search_config',
      'message_search_data',
      'message_search_docsize',
      'message_search_idx',
      'message_text',
      'messages',
      'pairing_links',
      'provider_limits',
      'provider_profiles',
      'pull_requests',
      'schema_version',
      'session_pull_requests',
      'sessions',
      'stash_items',
      'subagents',
      'threads',
      'tool_output',
      'turn_activity',
      'turn_notices',
      'turns',
      'workspace_composer_preferences',
      'workspaces',
    ])
    expect(runMigrations(database, MIGRATIONS)).toBe(39)
  })

  it('upgrades sequentially across restarts and leaves already-applied versions untouched', async () => {
    const directory = await dataDir()
    const first = openEnvironmentDatabase(directory, sequential.slice(0, 1))
    first.prepare('INSERT INTO items (id) VALUES (?)').run(1)
    expect(readSchemaVersion(first)).toBe(1)
    expect(first.prepare('PRAGMA table_info(items)').all()).toHaveLength(1)
    first.close()

    const upgraded = openEnvironmentDatabase(directory, sequential)
    databases.push(upgraded)
    expect(readSchemaVersion(upgraded)).toBe(2)
    expect(upgraded.prepare('SELECT id, name FROM items').all()).toEqual([{ id: 1, name: null }])
    expect(runMigrations(upgraded, sequential)).toBe(2)
  })

  it('refuses to open a database whose schema is newer than this server knows', async () => {
    const directory = await dataDir()
    const current = openEnvironmentDatabase(directory, sequential)
    current.exec('UPDATE schema_version SET version = 99')
    current.exec('PRAGMA user_version = 99')
    current.close()

    expect(() => openEnvironmentDatabase(directory, sequential)).toThrow(SchemaTooNewError)
    expect(() => openEnvironmentDatabase(directory, sequential)).toThrow(
      'Database schema version 99 is newer than this server supports (latest known is 2).',
    )
    const database = openRaw(join(directory, DATABASE_FILENAME))
    expect(readSchemaVersion(database)).toBe(99)
    expect(tableNames(database)).toEqual(['items', 'schema_version'])
  })

  it('rolls back a failed upgrade so neither objects nor the recorded version leak', async () => {
    const directory = await dataDir()
    const first = openEnvironmentDatabase(directory, sequential.slice(0, 1))
    first.close()

    expect(() =>
      openEnvironmentDatabase(directory, [
        sequential[0]!,
        {
          version: 2,
          name: 'broken',
          up(database) {
            database.exec('CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT')
            throw new Error('migration failed')
          },
        },
      ]),
    ).toThrow('migration failed')

    const database = openRaw(join(directory, DATABASE_FILENAME))
    expect(readSchemaVersion(database)).toBe(1)
    expect(tableNames(database)).toEqual(['items', 'schema_version'])
  })

  it('upgrades a legacy v1 composer database without losing its data', async () => {
    const directory = await dataDir()
    const legacy = openRaw(join(directory, DATABASE_FILENAME))
    legacy.exec(`
      CREATE TABLE provider_profiles (
        provider_id TEXT PRIMARY KEY NOT NULL,
        agent_info_json TEXT,
        available_models_json TEXT,
        available_modes_json TEXT,
        default_model_id TEXT,
        default_mode_id TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE workspace_composer_preferences (
        workspace_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT,
        mode_id TEXT,
        config_values_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, provider_id)
      ) STRICT;
      INSERT INTO provider_profiles (provider_id, updated_at) VALUES ('cursor', 1);
      PRAGMA user_version = 1;
    `)
    legacy.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('SELECT provider_id FROM provider_profiles').all()).toEqual([
      { provider_id: 'cursor' },
    ])
    expect(tableNames(database)).toContain('message_parts')
  })

  it('stores complete ordered message parts without stream chunks', async () => {
    const database = openEnvironmentDatabase(await dataDir())
    databases.push(database)
    database.exec(`
      INSERT INTO workspaces (
        workspace_id, name, path, created_at, updated_at
      ) VALUES ('workspace-1', 'Workspace', '/workspace', 1, 1);
      INSERT INTO sessions (
        session_id, workspace_id, provider_id, status, created_at, updated_at
      ) VALUES ('session-1', 'workspace-1', 'cursor', 'idle', 1, 1);
      INSERT INTO threads (
        thread_id, session_id, workspace_id, created_at, updated_at
      ) VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1);
      INSERT INTO turns (
        turn_id, thread_id, workspace_id, state, started_at, updated_at
      ) VALUES ('turn-1', 'thread-1', 'workspace-1', 'completed', 1, 1);
      INSERT INTO messages (
        message_id, workspace_id, thread_id, turn_id, role, ordinal, is_final,
        created_at, updated_at
      ) VALUES (
        'message-1', 'workspace-1', 'thread-1', 'turn-1', 'assistant', 0, 1, 1, 1
      );
      INSERT INTO message_parts (
        part_id, message_id, ordinal, part_type, content_json, created_at, updated_at
      ) VALUES
        ('part-2', 'message-1', 1, 'resource_link',
         '{"type":"resource_link","uri":"file:///two"}', 1, 1),
        ('part-1', 'message-1', 0, 'text',
         '{"type":"text","text":"complete response"}', 1, 1);
    `)

    expect(
      database
        .prepare(
          `SELECT part_type, content_json FROM message_parts
           WHERE message_id = ? ORDER BY ordinal`,
        )
        .all('message-1'),
    ).toEqual([
      { part_type: 'text', content_json: '{"type":"text","text":"complete response"}' },
      {
        part_type: 'resource_link',
        content_json: '{"type":"resource_link","uri":"file:///two"}',
      },
    ])
    expect(tableNames(database)).not.toContain('stream_chunks')
  })

  it('rejects relationships that cross workspace ownership', async () => {
    const database = openEnvironmentDatabase(await dataDir())
    databases.push(database)
    database.exec(`
      INSERT INTO workspaces (
        workspace_id, name, path, created_at, updated_at
      ) VALUES
        ('workspace-1', 'One', '/one', 1, 1),
        ('workspace-2', 'Two', '/two', 1, 1);
      INSERT INTO sessions (
        session_id, workspace_id, provider_id, status, created_at, updated_at
      ) VALUES
        ('session-1', 'workspace-1', 'cursor', 'idle', 1, 1),
        ('session-2', 'workspace-2', 'cursor', 'idle', 1, 1);
      INSERT INTO threads (
        thread_id, session_id, workspace_id, created_at, updated_at
      ) VALUES ('thread-2', 'session-2', 'workspace-2', 1, 1);
      INSERT INTO turns (
        turn_id, thread_id, workspace_id, state, started_at, updated_at
      ) VALUES ('turn-2', 'thread-2', 'workspace-2', 'completed', 1, 1);
      INSERT INTO messages (
        message_id, workspace_id, thread_id, turn_id, role, ordinal, created_at, updated_at
      ) VALUES (
        'message-2', 'workspace-2', 'thread-2', 'turn-2', 'assistant', 0, 1, 1
      );
    `)

    expect(() =>
      database.exec(`
        INSERT INTO sessions (
          session_id, workspace_id, parent_session_id, provider_id, status,
          created_at, updated_at
        ) VALUES (
          'cross-workspace-child', 'workspace-2', 'session-1', 'cursor', 'idle', 1, 1
        )
      `),
    ).toThrow(/FOREIGN KEY constraint failed/)
    expect(() =>
      database.exec(`
        INSERT INTO attachments (
          attachment_id, workspace_id, message_id, storage_key, name, mime_type,
          size_bytes, created_at
        ) VALUES (
          'cross-workspace-attachment', 'workspace-1', 'message-2', 'blob-cross',
          'note.txt', 'text/plain', 1, 1
        )
      `),
    ).toThrow(/FOREIGN KEY constraint failed/)
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it("rebuilds attachments so a draft's held image can outlive its project, keeping every row", async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 18))
    previous.exec(`
      INSERT INTO authorized_clients (client_id, label, credential_hash, scopes_json, created_at)
        VALUES ('client-1', 'laptop', X'01', '[]', 1);
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'cursor', 'idle', 1, 1);
      INSERT INTO attachments (attachment_id, workspace_id, uploaded_by_client_id, storage_key,
        name, mime_type, size_bytes, metadata_json, created_at, session_id, source)
      VALUES
        ('held', 'workspace-1', 'client-1', 'uploads/held', 'a.png', 'image/png', 3,
          '{"source":"prompt"}', 5, NULL, 'prompt'),
        ('sent', 'workspace-1', 'client-1', 'uploads/sent', 'b.png', 'image/png', 4,
          '{"sessionId":"session-1","source":"prompt"}', 6, 'session-1', 'prompt'),
        ('made', 'workspace-1', NULL, 'uploads/made', 'c.png', 'image/png', 5,
          '{"sessionId":"session-1","source":"generated"}', 7, 'session-1', 'generated');
    `)
    const before = previous.prepare('SELECT * FROM attachments ORDER BY attachment_id').all()
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('SELECT * FROM attachments ORDER BY attachment_id').all()).toEqual(
      before,
    )
    expect(
      (database.prepare('PRAGMA index_list(attachments)').all() as { name: string }[])
        .map((index) => index.name)
        .filter((name) => !name.startsWith('sqlite_autoindex'))
        .sort(),
    ).toEqual([
      'attachments_message_id_idx',
      'attachments_session_created_idx',
      'attachments_uploaded_by_client_id_idx',
      'attachments_workspace_id_idx',
    ])

    // The project goes: its session takes its own images along, and the held
    // one stays, with no project, for whichever draft names it.
    database.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run('workspace-1')
    expect(
      database.prepare('SELECT attachment_id, workspace_id, session_id FROM attachments').all(),
    ).toEqual([{ attachment_id: 'held', workspace_id: null, session_id: null }])
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('gives pre-existing client rows a kind and an idle expiry, and fails closed on new ones', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 3))
    previous.exec(`
      INSERT INTO authorized_clients (
        client_id, label, credential_hash, scopes_json, created_at, last_seen_at
      ) VALUES
        ('seen', 'Seen', X'01', '["read"]', 1000, 5000),
        ('never', 'Never seen', X'02', '["read"]', 2000, NULL)
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(
      database
        .prepare('SELECT client_id, kind, expires_at FROM authorized_clients ORDER BY client_id')
        .all(),
    ).toEqual([
      { client_id: 'never', kind: 'paired', expires_at: 2000 + 30 * 24 * 60 * 60 * 1000 },
      { client_id: 'seen', kind: 'paired', expires_at: 5000 + 30 * 24 * 60 * 60 * 1000 },
    ])
    database.exec(`
      INSERT INTO authorized_clients (client_id, label, credential_hash, scopes_json, created_at)
      VALUES ('implicit', 'Implicit', X'03', '["read"]', 3000)
    `)
    expect(
      database
        .prepare('SELECT kind, expires_at FROM authorized_clients WHERE client_id = ?')
        .get('implicit'),
    ).toEqual({ kind: 'paired', expires_at: 0 })
    expect(() =>
      database.exec(`
        INSERT INTO authorized_clients (client_id, label, kind, credential_hash, scopes_json, created_at)
        VALUES ('bad-kind', 'Bad', 'root', X'04', '["read"]', 4000)
      `),
    ).toThrow(/CHECK constraint failed/)
  })

  it('adds turn notices and the rest of a failure, keeping failed turns as they were', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 25))
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'Project', '/project', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'claude', 'error', 1, 1);
      INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
        VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1);
      INSERT INTO turns (turn_id, thread_id, workspace_id, state, failure_reason, started_at, updated_at)
        VALUES ('turn-1', 'thread-1', 'workspace-1', 'failed', 'provider_error', 1, 1);
    `)
    expect(tableNames(previous)).not.toContain('turn_notices')
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(
      database
        .prepare(
          'SELECT failure_reason, failure_action, failure_resets_at, failure_detail FROM turns',
        )
        .get(),
    ).toEqual({
      failure_reason: 'provider_error',
      failure_action: null,
      failure_resets_at: null,
      failure_detail: null,
    })
    database.exec(`
      INSERT INTO turn_notices (
        notice_id, workspace_id, thread_id, turn_id, ordinal, notice_json, created_at
      ) VALUES ('notice-1', 'workspace-1', 'thread-1', 'turn-1', 0, '{}', 1)
    `)
    // A notice belongs to its turn and goes with it.
    database.prepare('DELETE FROM turns WHERE turn_id = ?').run('turn-1')
    expect(database.prepare('SELECT COUNT(*) AS count FROM turn_notices').get()).toEqual({
      count: 0,
    })
  })

  it('adds a queryable audit_events table when upgrading from v4', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 4))
    previous.exec(`
      INSERT INTO authorized_clients (
        client_id, label, kind, credential_hash, scopes_json, created_at, expires_at
      ) VALUES ('client-1', 'Phone', 'paired', X'01', '["read"]', 1, 1)
    `)
    expect(tableNames(previous)).not.toContain('audit_events')
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(tableNames(database)).toContain('audit_events')
    expect(database.prepare('SELECT client_id FROM authorized_clients').all()).toEqual([
      { client_id: 'client-1' },
    ])
    database.exec(`
      INSERT INTO audit_events (
        event_id, type, outcome, at, client_id, command, remote_address, details_json
      ) VALUES (
        'event-1', 'token.issued', 'issued', 1, 'client-1', 'client.issue', NULL, '{}'
      )
    `)
    expect(database.prepare('SELECT type, outcome, command FROM audit_events').all()).toEqual([
      { type: 'token.issued', outcome: 'issued', command: 'client.issue' },
    ])
    expect(() =>
      database.exec(`
        INSERT INTO audit_events (
          event_id, type, outcome, at, details_json
        ) VALUES ('bad-outcome', 'token.issued', 'ok', 1, '{}')
      `),
    ).toThrow(/CHECK constraint failed/)
  })

  it('keeps client credentials unique without making attribution an owner', async () => {
    const database = openEnvironmentDatabase(await dataDir())
    databases.push(database)
    database.exec(`
      INSERT INTO authorized_clients (
        client_id, label, credential_hash, scopes_json, created_at
      ) VALUES ('client-1', 'Browser', X'0102', '["environment"]', 1);
      INSERT INTO stash_items (
        stash_item_id, content_json, created_by_client_id, created_at, updated_at
      ) VALUES ('stash-1', '{"text":"shared"}', 'client-1', 1, 1);
    `)

    expect(() =>
      database.exec(`
        INSERT INTO authorized_clients (
          client_id, label, credential_hash, scopes_json, created_at
        ) VALUES ('client-2', 'Duplicate', X'0102', '["environment"]', 1)
      `),
    ).toThrow(/UNIQUE constraint failed/)

    database.prepare('DELETE FROM authorized_clients WHERE client_id = ?').run('client-1')
    expect(database.prepare('SELECT created_by_client_id FROM stash_items').get()).toEqual({
      created_by_client_id: null,
    })
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('enforces the documented session deletion graph', async () => {
    const database = openEnvironmentDatabase(await dataDir())
    databases.push(database)
    database.exec(`
      INSERT INTO authorized_clients (
        client_id, label, credential_hash, scopes_json, created_at
      ) VALUES ('client-1', 'Browser', X'0102', '["environment"]', 1);
      INSERT INTO workspaces (
        workspace_id, name, path, created_at, updated_at
      ) VALUES ('workspace-1', 'Workspace', '/workspace', 1, 1);
      INSERT INTO sessions (
        session_id, workspace_id, provider_id, created_by_client_id, status,
        created_at, updated_at
      ) VALUES ('session-1', 'workspace-1', 'cursor', 'client-1', 'idle', 1, 1);
      INSERT INTO sessions (
        session_id, workspace_id, parent_session_id, provider_id, status,
        created_at, updated_at
      ) VALUES ('session-child', 'workspace-1', 'session-1', 'cursor', 'idle', 1, 1);
      INSERT INTO threads (
        thread_id, session_id, workspace_id, created_at, updated_at
      ) VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1);
      INSERT INTO turns (
        turn_id, thread_id, workspace_id, state, started_at, updated_at
      ) VALUES ('turn-1', 'thread-1', 'workspace-1', 'waiting', 1, 1);
      INSERT INTO messages (
        message_id, workspace_id, thread_id, turn_id, role, ordinal, created_at, updated_at
      ) VALUES (
        'message-1', 'workspace-1', 'thread-1', 'turn-1', 'assistant', 0, 1, 1
      );
      INSERT INTO message_parts (
        part_id, message_id, ordinal, part_type, content_json, created_at, updated_at
      ) VALUES ('part-1', 'message-1', 0, 'text', '{"type":"text","text":"partial"}', 1, 1);
      INSERT INTO interactions (
        interaction_id, turn_id, kind, state, request_json, created_at, updated_at
      ) VALUES ('interaction-1', 'turn-1', 'question', 'pending',
                '{"questions":[]}', 1, 1);
      INSERT INTO drafts (
        draft_id, session_id, content_json, revision, updated_by_client_id, created_at,
        updated_at
      ) VALUES ('session-1', 'session-1', '{"text":"unfinished"}', 1, 'client-1', 1, 1);
      INSERT INTO stash_items (
        stash_item_id, workspace_id, source_session_id, content_json,
        created_by_client_id, created_at, updated_at
      ) VALUES ('stash-1', 'workspace-1', 'session-1', '{"text":"keep me"}',
                'client-1', 1, 1);
      INSERT INTO attachments (
        attachment_id, workspace_id, message_id, storage_key, name, mime_type,
        size_bytes, created_at
      ) VALUES ('attachment-1', 'workspace-1', 'message-1', 'blob-1', 'note.txt',
                'text/plain', 7, 1);
      INSERT INTO event_streams (
        scope_key, scope_type, epoch, head_sequence, updated_at
      ) VALUES ('environment:1', 'environment', 'epoch-1', 1, 1);
      INSERT INTO event_streams (
        scope_key, scope_type, session_id, epoch, head_sequence, updated_at
      ) VALUES ('session:1', 'session', 'session-1', 'epoch-1', 1, 1);
      INSERT INTO event_streams (
        scope_key, scope_type, session_id, thread_id, epoch, head_sequence, updated_at
      ) VALUES ('thread:1', 'thread', 'session-1', 'thread-1', 'epoch-1', 1, 1);
      INSERT INTO event_log (
        scope_key, sequence, event_id, event_name, event_json, created_at
      ) VALUES
        ('environment:1', 1, 'event-environment', 'session.deleted', '{}', 1),
        ('session:1', 1, 'event-session', 'thread.created', '{}', 1),
        ('thread:1', 1, 'event-thread', 'message.delta', '{}', 1);
    `)

    database.prepare('DELETE FROM sessions WHERE session_id = ?').run('session-1')

    for (const table of [
      'sessions',
      'threads',
      'turns',
      'messages',
      'message_parts',
      'interactions',
      'drafts',
      'attachments',
    ]) {
      expect(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
    }
    expect(database.prepare('SELECT scope_key FROM event_streams').all()).toEqual([
      { scope_key: 'environment:1' },
    ])
    expect(database.prepare('SELECT event_id FROM event_log').all()).toEqual([
      { event_id: 'event-environment' },
    ])
    expect(database.prepare('SELECT source_session_id FROM stash_items').get()).toEqual({
      source_session_id: null,
    })
    expect(database.prepare('SELECT workspace_id FROM workspaces').all()).toEqual([
      { workspace_id: 'workspace-1' },
    ])
    expect(database.prepare('SELECT client_id FROM authorized_clients').all()).toEqual([
      { client_id: 'client-1' },
    ])
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('moves what providers listed off the sessions, onto their chats and workspaces', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 22))
    const older = [{ name: 'older', description: '' }]
    const newer = [{ name: 'newer', description: '' }]
    const fast = [{ type: 'boolean', id: 'fast', name: 'Fast', currentValue: true }]
    const insertSession = previous.prepare(`
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, composer_json,
        created_at, updated_at) VALUES (?, 'workspace-1', 'cursor', 'idle', ?, 1, ?)`)
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
    `)
    insertSession.run(
      'old',
      JSON.stringify({ modelId: 'a', availableCommands: older, configOptions: fast }),
      5,
    )
    // The newest report on the pair stands; its empty settings are no report.
    insertSession.run('new', JSON.stringify({ availableCommands: newer, configOptions: [] }), 9)
    insertSession.run('plain', JSON.stringify({ modelId: 'b' }), 12)
    previous.exec(`
      INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at) VALUES
        ('thread-old', 'old', 'workspace-1', 1, 1),
        ('thread-new', 'new', 'workspace-1', 1, 1),
        ('thread-plain', 'plain', 'workspace-1', 1, 1);
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(
      database
        .prepare('SELECT session_id, composer_json FROM sessions ORDER BY session_id')
        .all()
        .map((row) => ({ ...row })),
    ).toEqual([
      { session_id: 'new', composer_json: '{}' },
      { session_id: 'old', composer_json: '{"modelId":"a"}' },
      { session_id: 'plain', composer_json: '{"modelId":"b"}' },
    ])
    const listing = (threadId: string) =>
      (
        database.prepare('SELECT listing_json FROM threads WHERE thread_id = ?').get(threadId) as {
          listing_json: string | null
        }
      ).listing_json
    expect(JSON.parse(listing('thread-old')!)).toEqual({
      availableCommands: older,
      configOptions: fast,
    })
    expect(JSON.parse(listing('thread-new')!)).toEqual({
      availableCommands: newer,
      configOptions: [],
    })
    expect(listing('thread-plain')).toBeNull()
    expect({
      ...(database.prepare('SELECT * FROM composer_listings').get() as object),
    }).toEqual({
      workspace_id: 'workspace-1',
      provider_id: 'cursor',
      config_options_json: JSON.stringify(fast),
      commands_json: JSON.stringify(newer),
      source_session_id: 'new',
      updated_at: 9,
    })
  })

  it('adds the pin column to existing sessions, leaving them unpinned', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 23))
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, title, settled_at,
        created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'cursor', 'idle', 'Kept', 7, 1, 2);
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(
      database
        .prepare('SELECT title, settled_at, pinned_at, cooking_at, updated_at FROM sessions')
        .all(),
    ).toEqual([{ title: 'Kept', settled_at: 7, pinned_at: null, cooking_at: null, updated_at: 2 }])
  })

  it('adds a phase to messages, leaving every older message without one', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 34))
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'codex', 'idle', 1, 1);
      INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
        VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1);
      INSERT INTO turns (turn_id, thread_id, workspace_id, state, started_at, updated_at)
        VALUES ('turn-1', 'thread-1', 'workspace-1', 'completed', 1, 1);
      INSERT INTO messages (message_id, workspace_id, thread_id, turn_id, role, ordinal, is_final,
        created_at, updated_at)
        VALUES ('message-1', 'workspace-1', 'thread-1', 'turn-1', 'assistant', 0, 1, 1, 1);
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('SELECT message_id, phase FROM messages').all()).toEqual([
      { message_id: 'message-1', phase: null },
    ])
    const insert = (id: string, ordinal: number, phase: string) =>
      database.exec(`
        INSERT INTO messages (message_id, workspace_id, thread_id, turn_id, role, ordinal,
          is_final, created_at, updated_at, phase)
          VALUES ('${id}', 'workspace-1', 'thread-1', 'turn-1', 'assistant', ${ordinal}, 1, 1, 1,
            '${phase}')
      `)
    insert('message-2', 1, 'commentary')
    insert('message-3', 2, 'partial_answer')
    insert('message-4', 3, 'final_answer')
    expect(() => insert('message-5', 4, 'summary')).toThrow(/CHECK constraint failed/)
  })

  it('adds provider turn and item ids, null on old rows, turn ids unique per thread', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 35))
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'codex', 'idle', 1, 1),
               ('session-2', 'workspace-1', 'codex', 'idle', 1, 1);
      INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
        VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1),
               ('thread-2', 'session-2', 'workspace-1', 1, 1);
      INSERT INTO turns (turn_id, thread_id, workspace_id, state, started_at, updated_at)
        VALUES ('turn-1', 'thread-1', 'workspace-1', 'completed', 1, 1),
               ('turn-2', 'thread-1', 'workspace-1', 'completed', 1, 1),
               ('turn-3', 'thread-2', 'workspace-1', 'completed', 1, 1);
      INSERT INTO turn_activity (activity_id, workspace_id, thread_id, turn_id, kind, ordinal,
        state_json, created_at, updated_at)
        VALUES ('tool-1', 'workspace-1', 'thread-1', 'turn-1', 'tool', 0, '{}', 1, 1);
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('SELECT turn_id, provider_turn_id FROM turns').all()).toEqual([
      { turn_id: 'turn-1', provider_turn_id: null },
      { turn_id: 'turn-2', provider_turn_id: null },
      { turn_id: 'turn-3', provider_turn_id: null },
    ])
    expect(database.prepare('SELECT activity_id, external_id FROM turn_activity').all()).toEqual([
      { activity_id: 'tool-1', external_id: null },
    ])
    const stamp = (turn: string, id: string) =>
      database.prepare('UPDATE turns SET provider_turn_id = ? WHERE turn_id = ?').run(id, turn)
    // A forked thread reuses its source's turn ids: unique per thread only.
    stamp('turn-1', 'codex-turn-a')
    stamp('turn-3', 'codex-turn-a')
    expect(() => stamp('turn-2', 'codex-turn-a')).toThrow(/UNIQUE constraint failed/)
    // An item id may repeat across a thread's activity.
    database.exec(`
      UPDATE turn_activity SET external_id = 'call_1';
      INSERT INTO turn_activity (activity_id, workspace_id, thread_id, turn_id, kind, ordinal,
        state_json, created_at, updated_at, external_id)
        VALUES ('tool-2', 'workspace-1', 'thread-1', 'turn-2', 'tool', 1, '{}', 1, 1, 'call_1');
    `)
  })

  it('lets a turn be an operation turn, keeping every origin a turn had', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 37))
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'codex', 'idle', 1, 1);
      INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
        VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1);
      INSERT INTO turns (turn_id, thread_id, workspace_id, state, origin, started_at, updated_at)
        VALUES ('turn-1', 'thread-1', 'workspace-1', 'completed', NULL, 1, 1),
               ('turn-2', 'thread-1', 'workspace-1', 'completed', 'background', 2, 2),
               ('turn-3', 'thread-1', 'workspace-1', 'completed', 'delegated', 3, 3);
      INSERT INTO messages (message_id, workspace_id, thread_id, turn_id, role, ordinal, is_final,
        created_at, updated_at)
        VALUES ('message-1', 'workspace-1', 'thread-1', 'turn-1', 'user', 0, 1, 1, 1);
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('SELECT turn_id, origin FROM turns ORDER BY turn_id').all()).toEqual([
      { turn_id: 'turn-1', origin: null },
      { turn_id: 'turn-2', origin: 'background' },
      { turn_id: 'turn-3', origin: 'delegated' },
    ])
    const insert = (id: string, origin: string) =>
      database.exec(`
        INSERT INTO turns (turn_id, thread_id, workspace_id, state, origin, started_at, updated_at)
          VALUES ('${id}', 'thread-1', 'workspace-1', 'completed', '${origin}', 4, 4)
      `)
    insert('turn-4', 'review')
    insert('turn-5', 'compact')
    expect(() => insert('turn-6', 'operation')).toThrow(/CHECK constraint failed/)
    // The messages under the turns stayed where they were.
    expect(database.prepare('SELECT message_id, turn_id FROM messages').all()).toEqual([
      { message_id: 'message-1', turn_id: 'turn-1' },
    ])
  })

  it('adds the provider’s id to subagents, null on one filed before it', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 38))
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, created_at, updated_at)
        VALUES ('session-1', 'workspace-1', 'claude', 'idle', 1, 1);
      INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
        VALUES ('thread-1', 'session-1', 'workspace-1', 1, 1);
      INSERT INTO subagents (subagent_id, thread_id, owner_session_id, task_id, status,
        record_json, created_at, updated_at)
        VALUES ('subagent-1', 'thread-1', 'session-1', 'toolu_1', 'completed', '{}', 1, 1);
    `)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    expect(readSchemaVersion(database)).toBe(39)
    expect(database.prepare('SELECT task_id, provider_task_id FROM subagents').all()).toEqual([
      { task_id: 'toolu_1', provider_task_id: null },
    ])
  })

  it('takes a listing’s source from the newest session on each pair, by activity then id', async () => {
    const directory = await dataDir()
    const previous = openEnvironmentDatabase(directory, MIGRATIONS.slice(0, 22))
    const listed = (name: string) =>
      JSON.stringify({ availableCommands: [{ name, description: '' }] })
    const insertSession = previous.prepare(`
      INSERT INTO sessions (session_id, workspace_id, provider_id, status, composer_json,
        created_at, updated_at) VALUES (?, 'workspace-1', ?, 'idle', ?, 1, ?)`)
    previous.exec(`
      INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
        VALUES ('workspace-1', 'one', '/one', 1, 1);
    `)
    // Created newest last, so only `updated_at` and the id can decide.
    insertSession.run('newest', 'cursor', listed('newest'), 20)
    insertSession.run('older', 'cursor', listed('older'), 10)
    insertSession.run('tie-b', 'claude', listed('tie-b'), 30)
    insertSession.run('tie-a', 'claude', listed('tie-a'), 30)
    previous.close()

    const database = openEnvironmentDatabase(directory)
    databases.push(database)
    const rows = database
      .prepare(
        `SELECT provider_id, source_session_id, commands_json, updated_at
         FROM composer_listings ORDER BY provider_id`,
      )
      .all() as Array<{
      provider_id: string
      source_session_id: string
      commands_json: string
      updated_at: number
    }>
    expect(
      rows.map((row) => ({
        provider: row.provider_id,
        source: row.source_session_id,
        command: (JSON.parse(row.commands_json) as Array<{ name: string }>)[0]?.name,
        at: row.updated_at,
      })),
    ).toEqual([
      { provider: 'claude', source: 'tie-b', command: 'tie-b', at: 30 },
      { provider: 'cursor', source: 'newest', command: 'newest', at: 20 },
    ])
  })

  it('rejects a catalog that skips versions', () => {
    const database = new DatabaseSync(':memory:')
    databases.push(database)
    expect(() => runMigrations(database, [{ version: 2, name: 'gap', up() {} }])).toThrow(
      'numbered contiguously from 1',
    )
  })
})
